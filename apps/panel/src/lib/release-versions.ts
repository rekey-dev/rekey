/**
 * A version and its files, as `GET /tenant/applications/:id/release-versions`
 * sends them, and the version-wide forms put into the bodies
 * `PATCH /release-versions/:version` takes.
 */

import type { BadgeTone } from '@/components/Badge';
import { FULL_ROLLOUT, ROLLOUT_PRESETS } from './release-rollout';
import { DEFAULT_CHANNEL, PLATFORM_LABEL, dateToIso, readMinimumVersion, type ReleasePlatform, type ReleaseRow, type SignatureCheck } from './release-form';

export const RELEASES_DESCRIPTION =
  'Each release is a version of your app and its installers. Who receives it as an update is set under Who gets updates on the Setup page.';

export type ReleaseVersionStatus = 'DRAFT' | 'PUBLISHED' | 'WITHDRAWN' | 'MIXED';

export interface ReleaseVersion {
  version: string;
  channel: string;
  /** MIXED when the files do not share one status. */
  status: ReleaseVersionStatus;
  notes: string | null;
  releaseDate: string;
  publishedAt: string | null;
  /** The lowest share across the version's files. */
  rolloutPercentage: number;
  minimumVersion: string | null;
  entitlementKey: string | null;
  platforms: string[];
  totalSize: number;
  files: ReleaseRow[];
  createdAt: string;
  updatedAt: string;
}

export const SIGNATURE_CHECK: Record<SignatureCheck['status'], { label: string; tone: BadgeTone }> = {
  verified: { label: 'Verified', tone: 'success' },
  invalid: { label: 'Invalid', tone: 'danger' },
  unsigned: { label: 'Unsigned', tone: 'warning' },
  unverifiable: { label: 'Not checked', tone: 'neutral' },
};

export const VERSION_STATUS: Record<ReleaseVersionStatus, { label: string; tone: BadgeTone }> = {
  DRAFT: { label: 'Draft', tone: 'neutral' },
  PUBLISHED: { label: 'Published', tone: 'success' },
  WITHDRAWN: { label: 'Withdrawn', tone: 'warning' },
  MIXED: { label: 'Mixed', tone: 'info' },
};

/**
 * The page for one version.
 *
 * @example
 * versionHref('app_1', '1.5.0-beta.1', 'beta'); // '/applications/app_1/releases/v/1.5.0-beta.1?channel=beta'
 */
export function versionHref(applicationId: string, version: string, channel: string): string {
  return `/applications/${applicationId}/releases/v/${encodeURIComponent(version)}?channel=${encodeURIComponent(channel)}`;
}

/** The API path for one version. */
export function versionApiPath(applicationId: string, version: string, channel: string): string {
  return `/api/v1/tenant/applications/${encodeURIComponent(applicationId)}/release-versions/${encodeURIComponent(version)}?channel=${encodeURIComponent(channel)}`;
}

/** The channel a page was asked for, `latest` when none was. */
export function channelParam(value: string | string[] | undefined): string {
  return typeof value === 'string' && value !== '' ? value : DEFAULT_CHANNEL;
}

type Read<T> = { ok: true; body: T } | { ok: false; code: string };

function text(formData: FormData, name: string): string {
  return String(formData.get(name) ?? '').trim();
}

/**
 * The notes form. Emptied notes are cleared. The date is sent only when it
 * changed, because the form shows the day alone and resending it would move
 * the stored time to midnight.
 */
export function readVersionNotes(formData: FormData, storedReleaseDate: string | null): Read<{ notes: string | null; releaseDate?: string }> {
  const body: { notes: string | null; releaseDate?: string } = { notes: text(formData, 'notes') || null };
  const day = text(formData, 'releaseDate');
  if (day && day !== storedReleaseDate?.slice(0, 10)) {
    const iso = dateToIso(day);
    if (!iso) return { ok: false, code: 'releaseDate' };
    body.releaseDate = iso;
  }
  return { ok: true, body };
}

/** The advanced form: either field left empty is cleared. */
export function readVersionAdvanced(
  formData: FormData,
  version: string,
): Read<{ minimumVersion: string | null; entitlementKey: string | null }> {
  const minimum = readMinimumVersion(formData, version);
  if (!minimum.ok) return minimum;
  return { ok: true, body: { minimumVersion: minimum.body, entitlementKey: text(formData, 'entitlementKey') || null } };
}

/**
 * The share a publish or rollout form chose. Null when it chose none or sent
 * something else, so a broken form never sends a build to everyone.
 *
 * @example
 * readRollout(form({ rolloutPercentage: '25' })); // 25
 * readRollout(form({}));                          // null
 */
export function readRollout(formData: FormData): number | null {
  const raw = formData.get('rolloutPercentage');
  const share = typeof raw === 'string' && raw.trim() !== '' ? Number(raw) : NaN;
  return Number.isInteger(share) && share >= 1 && share <= FULL_ROLLOUT ? share : null;
}

/** The presets a rollout choice offers, with the current share added when it is not one of them. */
export function rolloutChoices(current: number): number[] {
  const presets: number[] = [...ROLLOUT_PRESETS];
  return presets.includes(current) ? presets : [...presets, current].sort((a, b) => b - a);
}

/**
 * What would go wrong if this version were published as it is. `blocking`
 * lists what the API refuses; `warnings` lists common mistakes it allows.
 *
 * @example
 * publishGaps([{ platform: 'mac', format: 'dmg', signature: null, upload: null }]).warnings[0];
 * // 'There is a macOS .dmg but no .zip. ...'
 */
export function publishGaps(
  files: ReadonlyArray<Pick<ReleaseRow, 'platform' | 'format' | 'signature' | 'upload' | 'signatureCheck'>>,
): { blocking: string[]; warnings: string[] } {
  const blocking: string[] = [];
  const warnings: string[] = [];
  if (files.length === 0) blocking.push('Add a file first.');
  const checking = files.filter((f) => f.upload?.status === 'PENDING').length;
  if (checking > 0) blocking.push(`${checking === 1 ? 'A file is' : `${checking} files are`} still being checked. Publish once the check passes.`);
  const failed = files.filter((f) => f.upload?.status === 'FAILED').length;
  if (failed > 0) blocking.push(`${failed === 1 ? 'A file' : `${failed} files`} failed the check. Delete and add again before publishing.`);
  // A file still being checked, or that failed, is already named above.
  // A linked file is never read, so a signature made with the signing key is all that can be checked.
  const unsigned = files.filter(
    (f) =>
      f.signatureCheck &&
      f.signatureCheck.status !== 'verified' &&
      !(f.upload === null && f.signatureCheck.status === 'unverifiable') &&
      f.upload?.status !== 'PENDING' &&
      f.upload?.status !== 'FAILED',
  ).length;
  if (unsigned > 0) {
    blocking.push(
      `${unsigned === 1 ? 'A file needs' : `${unsigned} files need`} a signature made with your signing key. Use Replace signature to attach the .sig made for it, or remove the key on the Setup page.`,
    );
  }
  const mac = files.filter((f) => f.platform === 'mac');
  if (mac.some((f) => f.format === 'dmg') && !mac.some((f) => f.format === 'zip')) {
    warnings.push('There is a macOS .dmg but no .zip. electron-updater on macOS updates from the .zip, so Mac customers will not get this update in the app.');
  }
  const signed = files.filter((f) => f.signature !== null).length;
  if (signed > 0 && signed < files.length) {
    warnings.push('Some files have a signature and others do not. If your app checks signatures, the unsigned files will fail to install.');
  }
  return { blocking, warnings };
}

/**
 * Whether a version's page takes new files: until one of its files is
 * published. A version whose files were all withdrawn, or withdrawn beside
 * new drafts, still does.
 *
 * @example
 * takesNewFiles(null); // true, nothing saved yet
 */
export function takesNewFiles(version: Pick<ReleaseVersion, 'files'> | null): boolean {
  return !version || !version.files.some((f) => f.status === 'PUBLISHED');
}

/**
 * The version after this one with its last number raised by one.
 *
 * @example
 * nextPatchVersion('1.4.0');        // '1.4.1'
 * nextPatchVersion('1.5.0-beta.1'); // '1.5.0-beta.2'
 */
export function nextPatchVersion(version: string): string {
  return version.replace(/(\d+)(?!.*\d)/, (n) => String(Number(n) + 1));
}

/**
 * What a publish moves. The API publishes only drafts unless asked to bring
 * withdrawn files back too, so withdrawn files are listed apart when they stay
 * out, along with the platforms no file covers.
 *
 * @example
 * publishPlan(files, false); // { included: [draft files], withdrawn: [withdrawn files], missingPlatforms: ['Linux', 'Android'] }
 */
export function publishPlan(
  files: readonly ReleaseRow[],
  includeWithdrawn: boolean,
): { included: ReleaseRow[]; withdrawn: ReleaseRow[]; missingPlatforms: string[] } {
  const included = files.filter((f) => f.status === 'DRAFT' || (includeWithdrawn && f.status === 'WITHDRAWN'));
  const withdrawn = includeWithdrawn ? [] : files.filter((f) => f.status === 'WITHDRAWN');
  const covered = new Set(files.filter((f) => f.status !== 'WITHDRAWN' || includeWithdrawn).map((f) => f.platform));
  const missingPlatforms = (Object.keys(PLATFORM_LABEL) as ReleasePlatform[]).filter((p) => !covered.has(p)).map((p) => PLATFORM_LABEL[p]);
  return { included, withdrawn, missingPlatforms };
}
