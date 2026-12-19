/** `GET /tenant/applications/:id/release-overview`, and how the panel words it. */

import { formatFileSize, type ManifestAddresses, type ReleasePlatform } from './release-form';

export interface ReleaseOverview {
  newest: Array<{
    channel: string;
    platform: ReleasePlatform;
    version: string;
    rolloutPercentage: number;
    /** The version installs outside a staged rollout are offered. Null when no version is offered to everyone. */
    fullRolloutVersion: string | null;
    publishedVersions: number;
  }>;
  drafts: number;
  storage: {
    /** Where an upload goes. Null when uploads are not available. */
    uploads: 'MANAGED' | 'OWN' | null;
    /** An upload is known to work: always for managed storage, for an own bucket once one has. */
    uploadProven: boolean;
    usedBytes: number;
    /** The deployment's ceiling for any one product. */
    maxApplicationBytes: number | null;
    maxFileBytes: number;
    /** The limit in force for this product: the lower of the deployment's ceiling and its own limit. */
    applicationLimitBytes: number | null;
    applicationLimitSource: 'DEPLOYMENT' | 'APPLICATION' | null;
    /** What a workspace owner set for this product, or null. */
    ownLimitBytes: number | null;
    /** Workspace-wide, so absent for a MEMBER. Null when the workspace has no limit of its own. */
    workspaceLimitBytes?: number | null;
    workspaceRemainingBytes?: number | null;
    /** What one more upload may add: the lower of what the product and the workspace have left. */
    remainingBytes: number | null;
    binding: 'APPLICATION' | 'WORKSPACE' | null;
  };
  manifestMirror: null | {
    refreshMinutes: number;
    targets: Array<{
      channel: string;
      platform: ReleasePlatform;
      manifestUrl: string;
      changelogUrl: string;
      writtenAt: string | null;
      outOfDate: boolean;
      error: string | null;
    }>;
  };
}

/**
 * How much of the managed storage is used, in words. Null when nothing of
 * this product is stored there and it would not go there either.
 *
 * @example
 * storageUsage({ uploads: 'MANAGED', usedBytes: 1536, maxApplicationBytes: 10240, maxFileBytes: 2048 });
 * // '1.5 KiB of 10.0 KiB used'
 */
export function storageUsage(storage: ReleaseOverview['storage']): string | null {
  if (storage.applicationLimitBytes === null) return null;
  if (storage.uploads !== 'MANAGED' && storage.usedBytes === 0) return null;
  return `${formatFileSize(storage.usedBytes)} of ${formatFileSize(storage.applicationLimitBytes)} used`;
}

/** Below this share of the limit that runs out first, storage is "nearly full". */
const NEARLY_FULL = 0.1;

/**
 * Whether the next installer still fits. Null when uploads do not go to the
 * managed storage, where nothing here limits them.
 *
 * @example
 * storageState({ ...storage, binding: 'WORKSPACE', workspaceLimitBytes: 1000, remainingBytes: 0 }); // 'full'
 */
export function storageState(storage: ReleaseOverview['storage']): 'ok' | 'near' | 'full' | null {
  if (storage.uploads !== 'MANAGED' || storage.remainingBytes === null) return null;
  if (storage.remainingBytes === 0) return 'full';
  const limit = storage.binding === 'WORKSPACE' ? storage.workspaceLimitBytes : storage.applicationLimitBytes;
  return typeof limit === 'number' && storage.remainingBytes <= limit * NEARLY_FULL ? 'near' : 'ok';
}

/** How a workspace gets more storage. The same two routes the workspace limits card names. */
export const MORE_WORKSPACE_STORAGE =
  'On a self-hosted Rekey a deployment administrator raises the workspace limit; on Rekey Cloud, get in touch to buy more storage.';

/**
 * What to do about storage that is full or nearly full, by the limit that is
 * in the way. Null while there is room.
 *
 * @example
 * storageNotice({ ...storage, binding: 'APPLICATION', applicationLimitSource: 'APPLICATION', remainingBytes: 0 });
 * // { tone: 'error', text: 'This product has used the storage set aside for it. ...' }
 */
export function storageNotice(storage: ReleaseOverview['storage']): { tone: 'warning' | 'error'; text: string } | null {
  const state = storageState(storage);
  if (state === null || state === 'ok') return null;
  const full = state === 'full';
  const left = formatFileSize(storage.remainingBytes ?? 0);
  if (storage.binding === 'WORKSPACE') {
    return {
      tone: full ? 'error' : 'warning',
      text:
        (full
          ? 'The workspace has no installer storage left, so uploads to every product are refused. Nothing already stored is removed.'
          : `The workspace has ${left} of installer storage left, shared by every product.`) +
        ` Delete releases you no longer offer, in any product, to make room. ${MORE_WORKSPACE_STORAGE}`,
    };
  }
  const head = full
    ? 'This product has used the storage set aside for it, so uploads are refused. Nothing already stored is removed.'
    : `This product has ${left} of its storage left.`;
  return {
    tone: full ? 'error' : 'warning',
    text:
      storage.applicationLimitSource === 'APPLICATION'
        ? `${head} Delete releases you no longer offer, or have a workspace owner or admin raise this product's limit in Settings, Downloads and updates.`
        : `${head} Delete releases you no longer offer. This limit is set by whoever runs this Rekey deployment, for every product.`,
  };
}

const GIB = 1024 ** 3;

/**
 * A stored limit as the GiB the form shows. Not rounded: dividing by a power
 * of two is exact, so saving the form unchanged stores the same bytes.
 *
 * @example
 * storageLimitGib(2684354560); // '2.5'
 * storageLimitGib(500000);     // '0.0004656612873077393'
 */
export function storageLimitGib(bytes: number): string {
  return String(bytes / GIB);
}

/**
 * The limit an owner typed, in GiB, as the bytes the API takes. Blank removes
 * the limit. A positive entry too small to be a whole byte is refused rather
 * than saved as 0, which would refuse every upload.
 *
 * @example
 * readStorageLimit(form({ limitGib: '2.5' })); // { ok: true, maxBytes: 2684354560 }
 * readStorageLimit(form({ limitGib: '' }));    // { ok: true, maxBytes: null }
 * readStorageLimit(form({ limitGib: '1e-10' })); // { ok: false }
 */
export function readStorageLimit(formData: FormData): { ok: true; maxBytes: number | null } | { ok: false } {
  const typed = String(formData.get('limitGib') ?? '').trim();
  if (typed === '') return { ok: true, maxBytes: null };
  const gib = Number(typed);
  if (!Number.isFinite(gib) || gib < 0) return { ok: false };
  const maxBytes = Math.round(gib * GIB);
  if (gib > 0 && maxBytes === 0) return { ok: false };
  return { ok: true, maxBytes };
}

/** A storage refusal in the words of the page, by the limit that refused. Other refusals keep the API's own words. */
export const UPLOAD_REFUSAL: Record<string, string> = {
  RELEASE_STORAGE_QUOTA_EXCEEDED:
    'This product has no room for this file. Delete releases you no longer offer, then upload again. Setup shows the limit and who can raise it.',
  RELEASE_STORAGE_WORKSPACE_QUOTA_EXCEEDED:
    `The workspace has no room for this file. Delete releases you no longer offer, in any product, then upload again. ${MORE_WORKSPACE_STORAGE}`,
};

/**
 * Why one product's overview could not be shown: this person may not read its
 * releases, or the request failed and is worth trying again.
 *
 * @example
 * overviewFailure(new PanelApiError({ code: 'SCOPE_INSUFFICIENT', message: '', statusCode: 403 })); // 'denied'
 */
export function overviewFailure(err: unknown): 'denied' | 'failed' {
  const status = (err as { statusCode?: unknown } | null)?.statusCode;
  return status === 403 || status === 404 ? 'denied' : 'failed';
}

export interface MirroredAddresses extends ManifestAddresses {
  outOfDate: boolean;
}

/** The public copies as the manifest card lists them. */
export function mirroredAddresses(mirror: NonNullable<ReleaseOverview['manifestMirror']>): MirroredAddresses[] {
  return mirror.targets.map((t) => ({
    channel: t.channel,
    platform: t.platform,
    manifest: t.manifestUrl,
    changelog: t.changelogUrl,
    outOfDate: t.outOfDate,
  }));
}

/**
 * Which customers a newest version is for, in words.
 *
 * @example
 * newestLabel({ channel: 'beta', platform: 'mac' }, PLATFORM_LABEL, 'latest'); // 'Mac, beta channel'
 */
export function newestLabel(
  newest: { channel: string; platform: ReleasePlatform },
  platformLabel: Record<ReleasePlatform, string>,
  defaultChannel: string,
): string {
  return newest.channel === defaultChannel ? platformLabel[newest.platform] : `${platformLabel[newest.platform]}, ${newest.channel} channel`;
}
