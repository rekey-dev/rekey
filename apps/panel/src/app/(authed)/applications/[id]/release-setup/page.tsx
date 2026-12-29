import * as React from 'react';
import Link from '@/components/Link';
import { api, getApplication, getMe, readErrorFlash } from '@/lib/api';
import { ApiErrorText } from '@/components/api-error';
import { Banner } from '@/components/Banner';
import { BillingDisabledState } from '@/components/BillingDisabledState';
import { Card, SectionHeader } from '@/components/Card';
import { CopyButton } from '@/components/CopyButton';
import { SavedBanner } from '@/components/SavedBanner';
import type { Page } from '@/lib/paginate';
import {
  RELEASE_FORM_ERR,
  manifestAddresses,
  type ReleaseDownloadAccess,
  type ReleaseRow,
  type ReleaseSigningKey,
  type ReleaseStorage,
} from '@/lib/release-form';
import { mirroredAddresses, type ReleaseOverview } from '@/lib/release-overview';
import { publicApiBase } from '../billing/shared';
import { ReleaseDownloadAccessCard } from '../releases/ReleaseDownloadAccessCard';
import { ReleaseManifestCard } from '../releases/ReleaseManifestCard';
import { ReleaseSigningKeyCard } from '../releases/ReleaseSigningKeyCard';
import { readUploadCheck } from '@/lib/release-upload-check';
import { ReleaseStorageCard } from '../releases/ReleaseStorageCard';

function str(value: string | string[] | undefined): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

const GUIDE = 'https://github.com/rekey-dev/rekey/blob/main/docs/releases.md';

const ACCESS_SAVED: Record<string, string> = {
  public: 'Anyone with your app can now get updates.',
  licence: 'Updates are no longer offered to anyone with your app.',
  'account-on': 'Signed-in customers can now get updates.',
  'account-off': 'Signed-in customers no longer get updates through their account.',
};

/** One guide per kind of app. Each shows the full client code, kept in the docs so it never drifts from the API. */
const CLIENT_GUIDES = [
  { label: 'Electron', detail: 'electron-updater, generic provider', anchor: 'the-electron-updater-feed' },
  { label: 'Tauri', detail: 'the updater plugin', anchor: 'the-tauri-updater-endpoint' },
  { label: 'Rust', detail: 'the rekey-client crate', anchor: 'the-rust-client' },
  { label: 'Android', detail: 'APKs per ABI', anchor: 'android' },
  { label: 'Anything else', detail: 'request a download link over HTTP', anchor: 'requesting-a-download' },
] as const;

function ConnectCard({ applicationId }: { applicationId: string }): React.JSX.Element {
  const base = publicApiBase();
  return (
    <Card className="space-y-3">
      <div>
        <h3 className="text-sm font-medium">Connect your app</h3>
        <p className="mt-1 text-sm text-[var(--color-muted-fg)]">
          Your app asks Rekey whether there is a newer version. Rekey answers only for a customer whose licence is valid
          on that computer, and offers only the builds their plan includes. Your app needs the{' '}
          <Link href={`/applications/${applicationId}/api-keys`} className="text-[var(--color-primary)] underline underline-offset-2">
            publishable key
          </Link>{' '}
          and this server&apos;s address.
        </p>
      </div>
      {base ? (
        <div className="flex items-center gap-2">
          <code className="min-w-0 flex-1 truncate rounded-md bg-[var(--color-surface-muted)] px-2 py-1.5 font-mono text-xs">{base}</code>
          <CopyButton value={base} label="Copy address" />
        </div>
      ) : (
        <Banner tone="warning">
          The panel does not know the API&apos;s public address. Set NEXT_PUBLIC_API_URL on the panel to show it here.
        </Banner>
      )}
      <ul className="divide-y divide-[var(--color-border)] rounded-md border border-[var(--color-border)]">
        {CLIENT_GUIDES.map((g) => (
          <li key={g.anchor}>
            <a
              href={`${GUIDE}#${g.anchor}`}
              target="_blank"
              rel="noreferrer"
              className="flex items-center justify-between gap-3 px-3 py-2.5 text-sm hover:bg-[var(--color-surface-muted)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--color-primary)]"
            >
              <span>
                <span className="font-medium">{g.label}</span>
                <span className="text-[var(--color-muted-fg)]"> · {g.detail}</span>
              </span>
              <span className="text-[var(--color-primary)]">Guide ↗</span>
            </a>
          </li>
        ))}
      </ul>
    </Card>
  );
}

/** The largest page the releases list sends, which is as many files as the manifest card looks at. */
const MANIFEST_SAMPLE = 100;

export default async function ReleaseSetupPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}): Promise<React.JSX.Element> {
  const { id } = await params;
  const sp = await searchParams;
  const storageOpen = sp.storage === '1';
  const storageError = str(sp.storageError) ?? (storageOpen ? str(sp.error) : undefined);
  const limitOpen = sp.storageLimit === '1';
  const limitError = str(sp.limitError) ?? (limitOpen ? str(sp.error) : undefined);
  const pageError = !storageOpen && !limitOpen ? str(sp.error) : undefined;
  const { detail, fix } = await readErrorFlash(storageError ?? limitError ?? pageError);

  const app = await getApplication(id);
  if (!app.billingConfig.enabled) return <BillingDisabledState applicationId={id} />;

  const appPath = `/api/v1/tenant/applications/${encodeURIComponent(id)}`;
  const [{ items: releases }, storage, settings, overview, me, signingKey] = await Promise.all([
    api<Page<ReleaseRow>>({ method: 'GET', path: `${appPath}/releases?limit=${MANIFEST_SAMPLE}&offset=0` }),
    api<ReleaseStorage | null>({ method: 'GET', path: `${appPath}/release-storage` }),
    api<{ releaseDownloadAccess: ReleaseDownloadAccess; releaseAccountAccess: boolean }>({ method: 'GET', path: `${appPath}/release-settings` }),
    api<ReleaseOverview>({ method: 'GET', path: `${appPath}/release-overview` }),
    getMe(),
    api<ReleaseSigningKey | null>({ method: 'GET', path: `${appPath}/release-signing-key` }),
  ]);
  const setsLimit = me.activeRole === 'OWNER' || me.activeRole === 'ADMIN';
  const apiBase = publicApiBase();
  const accessSaved = str(sp.accessSaved);

  return (
    <div className="space-y-5">
      <SectionHeader
        title="Downloads and updates"
        description={
          <>
            How your app checks for updates, who may download, and where installers are stored. Versions themselves are
            in{' '}
            <Link href={`/applications/${id}/releases`} className="text-[var(--color-primary)] underline underline-offset-2">
              Releases
            </Link>
            .
          </>
        }
      />
      {accessSaved && (
        <SavedBanner
          params={['accessSaved']}
          message={ACCESS_SAVED[accessSaved] ?? 'Saved.'}
        />
      )}
      {sp.storageSaved === 'cors' && (
        <SavedBanner params={['storageSaved']} message="Storage saved, and your bucket now accepts uploads from this panel." />
      )}
      {sp.storageSaved === '1' && (
        <SavedBanner
          params={['storageSaved']}
          message="Storage saved. The key could not set your bucket's CORS rule. Under Where installers are stored, choose Check uploads to see why, or add the rule yourself."
        />
      )}
      {sp.signingKeySaved === '1' && <SavedBanner params={['signingKeySaved']} message="Signing key saved. Files are published only when their signature checks out." />}
      {sp.signingKeyRemoved === '1' && <SavedBanner params={['signingKeyRemoved']} message="Signing key removed." />}
      {sp.storageRemoved === '1' && <SavedBanner params={['storageRemoved']} message="Storage credentials removed." />}
      {str(sp.limitSaved) && (
        <SavedBanner
          params={['limitSaved']}
          message={sp.limitSaved === 'none' ? "This product's storage limit is removed." : "This product's storage limit is saved."}
        />
      )}
      {pageError && (
        <Banner tone="error">
          <ApiErrorText code={pageError} detail={detail} fix={fix} map={RELEASE_FORM_ERR} fallback="That did not work." />
        </Banner>
      )}

      <ConnectCard applicationId={id} />
      <ReleaseManifestCard
        addresses={apiBase ? manifestAddresses(apiBase, id, releases) : null}
        mirror={
          overview.manifestMirror
            ? { addresses: mirroredAddresses(overview.manifestMirror), refreshMinutes: overview.manifestMirror.refreshMinutes }
            : undefined
        }
      />
      <ReleaseDownloadAccessCard
        applicationId={id}
        access={settings.releaseDownloadAccess}
        accountAccess={settings.releaseAccountAccess}
      />
      <ReleaseSigningKeyCard applicationId={id} signingKey={signingKey} />
      <ReleaseStorageCard
        applicationId={id}
        storage={storage}
        uploads={overview.storage}
        uploadCheck={readUploadCheck(str(sp.uploadCheck))}
        error={{ code: storageError, detail, fix }}
        {...(setsLimit && { limit: { error: limitError, detail, fix } })}
      />
    </div>
  );
}
