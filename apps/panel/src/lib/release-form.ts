/**
 * The release forms: what an owner types, turned into the bodies the releases
 * API takes, and the API's refusals put into the words the form uses.
 */

export type ReleasePlatform = 'windows' | 'mac' | 'linux' | 'android';
export type ReleaseArch = 'x64' | 'arm64' | 'ia32' | 'armv7l' | 'universal';
export type ReleaseStatus = 'DRAFT' | 'PUBLISHED' | 'WITHDRAWN';
export type ReleaseDownloadAccess = 'LICENSE' | 'PUBLIC';

/** The installer kinds the API knows, in the order the form lists them. */
export const RELEASE_FORMATS = ['exe', 'msi', 'dmg', 'zip', 'pkg', 'appimage', 'deb', 'rpm', 'apk', 'aab', 'tar.gz', 'other'] as const;
export type ReleaseFormat = (typeof RELEASE_FORMATS)[number];

/** A release as `GET /tenant/applications/:id/releases` sends it. */
export interface ReleaseRow {
  id: string;
  version: string;
  channel: string;
  platform: ReleasePlatform;
  arch: ReleaseArch;
  format: ReleaseFormat;
  status: ReleaseStatus;
  publishedAt: string | null;
  minimumVersion: string | null;
  artifactUrl: string;
  /** The file name, decoded from the address. */
  fileName: string;
  sha512: string;
  size: number;
  releaseDate: string;
  notes: string | null;
  entitlementKey: string | null;
  /** The share of installs offered this version, 1 to 100. */
  rolloutPercentage: number;
  /** Set when the file was uploaded through Rekey, which checks it before the release can be published. */
  upload: ReleaseUpload | null;
  /** The detached signature shipped next to the installer, such as the text of a `.sig` or `.asc` file. */
  signature: string | null;
  /** The signature checked against the release signing key. Sent with a version's files; null when no key is set. */
  signatureCheck?: SignatureCheck | null;
  createdAt: string;
  updatedAt: string;
}

export interface SignatureCheck {
  status: 'verified' | 'invalid' | 'unsigned' | 'unverifiable';
  reason: string;
}

export interface ReleaseSigningKey {
  format: 'MINISIGN';
  publicKey: string;
  keyId: string | null;
  updatedAt: string;
}

export interface ReleaseUpload {
  storage: 'MANAGED' | 'OWN';
  status: 'PENDING' | 'VERIFIED' | 'FAILED';
  failure: string | null;
  publishWhenVerified: boolean;
}

/** `GET /tenant/applications/:id/release-storage`. Credentials are never sent back. */
export interface ReleaseStorage {
  host: string;
  region: string;
  updatedAt: string;
}

export interface ReleaseSystem {
  value: `${ReleasePlatform}/${ReleaseArch}`;
  label: string;
}

/** Platform and architecture as one choice, in the words a buyer's computer is described in. */
export const RELEASE_SYSTEMS: readonly ReleaseSystem[] = [
  { value: 'windows/x64', label: 'Windows (most PCs)' },
  { value: 'windows/arm64', label: 'Windows on ARM' },
  { value: 'windows/ia32', label: 'Windows, older 32-bit' },
  { value: 'mac/universal', label: 'Mac, Apple silicon and Intel (universal)' },
  { value: 'mac/arm64', label: 'Mac with Apple silicon (M1 and later)' },
  { value: 'mac/x64', label: 'Mac with Intel' },
  { value: 'linux/x64', label: 'Linux (most PCs)' },
  { value: 'linux/arm64', label: 'Linux on ARM, 64-bit' },
  { value: 'linux/armv7l', label: 'Linux on ARM, 32-bit' },
  { value: 'android/universal', label: 'Android, every device' },
  { value: 'android/arm64', label: 'Android, 64-bit ARM (most phones)' },
  { value: 'android/armv7l', label: 'Android, 32-bit ARM' },
  { value: 'android/x64', label: 'Android, Intel 64-bit' },
];

export const PLATFORM_LABEL: Record<ReleasePlatform, string> = {
  windows: 'Windows',
  mac: 'Mac',
  linux: 'Linux',
  android: 'Android',
};

export const STATUS_LABEL: Record<ReleaseStatus, string> = {
  DRAFT: 'Draft',
  PUBLISHED: 'Published',
  WITHDRAWN: 'Withdrawn',
};

export function systemLabel(platform: string, arch: string): string {
  return RELEASE_SYSTEMS.find((s) => s.value === `${platform}/${arch}`)?.label ?? `${platform} ${arch}`;
}

export const DEFAULT_CHANNEL = 'latest';

/** Same rules the API applies, checked first so the common mistakes get a sentence about the field. */
const SEMVER = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
const CHANNEL = /^[a-z0-9]+$/;
const SHA512_BASE64 = /^[A-Za-z0-9+/]{86}==$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;

/** Copy for the refusals the form raises itself, and for the API codes the panel words better. */
export const RELEASE_FORM_ERR: Record<string, string> = {
  version:
    'The version is three numbers with dots, such as 1.4.0. A test build can add a label, such as 1.5.0-beta.1. A + ending such as 1.4.0+7 is not accepted: raise the number instead.',
  RELEASE_VERSION_BUILD_METADATA:
    'A version cannot end in + and a build label, such as 1.4.0+7. Raise the version number for each new build instead.',
  system: 'Choose the platform this installer is for.',
  artifactUrl:
    'The web address must start with https:// and point at the installer file itself, not a folder or a page about it.',
  sha512:
    'The SHA-512 checksum is missing or not in the right form. Choose the installer file on your computer and it is filled in for you.',
  size: 'The file size is missing. Choose the installer file on your computer and it is filled in for you.',
  channel: 'The channel name is lowercase letters and digits only, such as latest or beta.',
  prerelease:
    'A version with a label such as -beta.1 is a test build, so it cannot go to everyone. Set the channel to beta.',
  releaseDate: 'The release date is not a date.',
  rolloutPercentage: 'Choose who gets it from the shares listed.',
  format: 'Choose the installer type from the list, or leave it to be read from the file name.',
  minimumVersion:
    'Require update below version takes three numbers with dots, such as 1.2.0, no higher than this version.',
  RELEASE_MINIMUM_VERSION_ABOVE_VERSION:
    'Require update below version is above this version. Enter this version or a lower one.',
  signature: 'A signature is text of up to 4096 characters, such as the contents of a .sig or .asc file.',
  RELEASE_FILE_PUBLISHED:
    'This file has been published, so its file and signature cannot change. Add the new file to a new version instead.',
  RELEASE_UPLOAD_NOT_VERIFIED:
    'A file is still being checked. This takes seconds for a small installer and a few minutes for a large one. The page updates when it passes; publish then.',
  RELEASE_VERSION_NOT_FOUND: 'This version has no files any more. Add a file to start it again.',
  RELEASE_UPLOAD_FAILED_CHECK:
    'An uploaded file is not the one that was chosen: it failed its check, so it can never be published. Delete that file and add it again.',
  RELEASE_UPLOAD_NOT_FOUND: 'That upload was already used or has expired. Choose the installer again to upload it afresh.',
  RELEASE_UPLOAD_NOT_RECEIVED: 'The file did not reach the storage. Choose the installer again to upload it afresh.',
  RELEASE_EXISTS:
    'This version already has a file for that platform and installer type. Delete that file first to replace it.',
  TENANT_ROLE_INSUFFICIENT: 'Only owners, admins and people with billing access can manage releases.',
  APP_ACCESS_DENIED: 'Your access to this product does not include managing releases.',
};

export const STORAGE_FORM_ERR: Record<string, string> = {
  host: 'The bucket address is a host name, such as my-bucket.s3.eu-west-1.amazonaws.com: letters, digits, dots and dashes, with no spaces.',
  region: 'Give the region, such as eu-west-1, or auto for Cloudflare R2.',
  accessKeyId: 'Give the access key ID.',
  secretAccessKey: 'Give the secret access key.',
  TENANT_ROLE_INSUFFICIENT: 'Only owners, admins and people with billing access can change download storage.',
};

/** The API names fields by their wire names; the form shows these. */
const FIELD_LABEL: Record<string, string> = {
  version: 'Version',
  channel: 'Channel',
  platform: 'Platform',
  arch: 'Platform',
  artifactUrl: 'Download address',
  sha512: 'SHA-512 checksum',
  size: 'File size',
  releaseDate: 'Release date',
  notes: 'Release notes',
  entitlementKey: 'Limit to plans with',
  format: 'Installer type',
  minimumVersion: 'Require update below version',
  signature: 'Signature',
  host: 'Bucket address',
  region: 'Region',
  accessKeyId: 'Access key ID',
  secretAccessKey: 'Secret access key',
};

/**
 * The API's validation message (`artifactUrl: Must be an https URL…`) with the
 * field named as the form names it.
 *
 * @example
 * plainValidationMessage('artifactUrl: Must be an https URL to a file.'); // 'Download address: Must be an https URL to a file.'
 */
export function plainValidationMessage(message: string): string {
  const match = /^([A-Za-z]+): (.*)$/s.exec(message);
  if (!match) return message;
  const label = FIELD_LABEL[match[1]!];
  return label ? `${label}: ${match[2]}` : message;
}

type Read<T> = { ok: true; body: T } | { ok: false; code: string };

function text(formData: FormData, name: string): string {
  return String(formData.get(name) ?? '').trim();
}

function isHttpsFileUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && url.pathname !== '/' && !url.pathname.endsWith('/');
  } catch {
    return false;
  }
}

/** The API reads a `+` in a path as a space, so the panel writes it the way the API asks. */
function encodePlus(url: string): string {
  const parsed = new URL(url);
  parsed.pathname = parsed.pathname.replaceAll('+', '%2B');
  return parsed.toString();
}

function readFile(formData: FormData): Read<{ artifactUrl: string; sha512: string; size: number }> {
  const artifactUrl = text(formData, 'artifactUrl');
  if (!isHttpsFileUrl(artifactUrl)) return { ok: false, code: 'artifactUrl' };
  const sha512 = text(formData, 'sha512');
  if (!SHA512_BASE64.test(sha512)) return { ok: false, code: 'sha512' };
  const size = Number(text(formData, 'size'));
  if (!Number.isSafeInteger(size) || size < 1) return { ok: false, code: 'size' };
  return { ok: true, body: { artifactUrl: encodePlus(artifactUrl), sha512, size } };
}

/**
 * A day from a date input as the ISO time the API takes, or null when it is not a date.
 *
 * @example
 * dateToIso('2026-12-05'); // '2026-12-05T00:00:00.000Z'
 */
export function dateToIso(value: string): string | null {
  if (!DATE.test(value)) return null;
  const date = new Date(`${value}T00:00:00.000Z`);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

export interface CreateReleaseBody {
  version: string;
  channel: string;
  platform: ReleasePlatform;
  arch: ReleaseArch;
  /** The file uploaded from the page. Sent in place of the address, checksum and size. */
  uploadId?: string;
  artifactUrl?: string;
  sha512?: string;
  size?: number;
  format?: ReleaseFormat;
  notes?: string;
  signature?: string;
}

/**
 * The version and channel a release is filed under, as typed: a leading v is
 * dropped, the channel defaults to `latest`, and a test build cannot go there.
 *
 * @example
 * readVersionTarget('v1.4.0', ''); // { ok: true, body: { version: '1.4.0', channel: 'latest' } }
 */
export function readVersionTarget(versionText: string, channelText: string): Read<{ version: string; channel: string }> {
  const version = versionText.trim().replace(/^v/i, '');
  if (!SEMVER.test(version) || version.includes('+')) return { ok: false, code: 'version' };
  const channel = channelText.trim().toLowerCase() || DEFAULT_CHANNEL;
  if (!CHANNEL.test(channel)) return { ok: false, code: 'channel' };
  if (channel === DEFAULT_CHANNEL && version.includes('-')) return { ok: false, code: 'prerelease' };
  return { ok: true, body: { version, channel } };
}

/** The floor field: empty is none, a leading v is dropped, and it cannot be above the release itself. */
export function readMinimumVersion(formData: FormData, version: string): Read<string | null> {
  const minimum = text(formData, 'minimumVersion').replace(/^v/i, '');
  if (!minimum) return { ok: true, body: null };
  if (!SEMVER.test(minimum) || isAbove(minimum, version)) return { ok: false, code: 'minimumVersion' };
  return { ok: true, body: minimum };
}

/** Whether `a` is a higher release than `b`, by the three numbers alone, which is all the form needs to catch a typo. */
function isAbove(a: string, b: string): boolean {
  const numbers = (v: string) => v.split(/[-+]/)[0]!.split('.').map(Number);
  const [left, right] = [numbers(a), numbers(b)];
  for (let i = 0; i < 3; i++) if (left[i] !== right[i]) return left[i]! > right[i]!;
  return false;
}

/**
 * The "Link a hosted file" form. The page fills in the version, channel and
 * notes; the owner gives the platform and the address, and the checksum and
 * size come from the file they pick.
 */
export function readHostedFile(formData: FormData): Read<CreateReleaseBody> {
  const target = readVersionTarget(text(formData, 'version'), text(formData, 'channel'));
  if (!target.ok) return target;
  const system = RELEASE_SYSTEMS.find((s) => s.value === text(formData, 'system'));
  if (!system) return { ok: false, code: 'system' };
  const [platform, arch] = system.value.split('/') as [ReleasePlatform, ReleaseArch];
  const file = readFile(formData);
  if (!file.ok) return file;
  const body: CreateReleaseBody = { ...target.body, platform, arch, ...file.body };
  const formatText = text(formData, 'format');
  if (formatText) {
    const format = RELEASE_FORMATS.find((f) => f === formatText);
    if (!format) return { ok: false, code: 'format' };
    body.format = format;
  }
  const notes = text(formData, 'notes');
  if (notes) body.notes = notes;
  return { ok: true, body };
}

export interface StorageBody {
  host: string;
  region: string;
  accessKeyId: string;
  secretAccessKey: string;
}

/** A pasted `https://bucket.host/path` is cut down to the host the API wants. */
export function readStorage(formData: FormData): Read<StorageBody> {
  let host = text(formData, 'host').toLowerCase();
  if (host.includes('://')) {
    try {
      host = new URL(host).host;
    } catch {
      return { ok: false, code: 'host' };
    }
  }
  host = host.replace(/\/.*$/, '');
  if (!/^[a-z0-9.-]+(?::\d{1,5})?$/.test(host)) return { ok: false, code: 'host' };
  const region = text(formData, 'region');
  if (!region) return { ok: false, code: 'region' };
  const accessKeyId = text(formData, 'accessKeyId');
  if (!accessKeyId) return { ok: false, code: 'accessKeyId' };
  const secretAccessKey = text(formData, 'secretAccessKey');
  if (!secretAccessKey) return { ok: false, code: 'secretAccessKey' };
  return { ok: true, body: { host, region, accessKeyId, secretAccessKey } };
}

export interface ManifestAddresses {
  channel: string;
  platform: ReleasePlatform;
  manifest: string;
  changelog: string;
}

/**
 * The public manifest and changelog addresses for each channel and system
 * that has a published release nobody needs a particular plan for, which is
 * what those documents list.
 *
 * @example
 * manifestAddresses('https://api.example.com', 'app_1', rows)[0]?.manifest;
 * // 'https://api.example.com/api/v1/releases/manifest/app_1/latest/windows/latest.yml'
 */
export function manifestAddresses(apiBase: string, applicationId: string, rows: readonly ReleaseRow[]): ManifestAddresses[] {
  const seen = new Map<string, ManifestAddresses>();
  for (const row of rows) {
    if (row.status !== 'PUBLISHED' || row.entitlementKey !== null) continue;
    const base = `${apiBase}/api/v1/releases/manifest/${encodeURIComponent(applicationId)}/${row.channel}/${row.platform}`;
    seen.set(`${row.channel}/${row.platform}`, {
      channel: row.channel,
      platform: row.platform,
      manifest: `${base}/latest.yml`,
      changelog: `${base}/changelog.yml`,
    });
  }
  return [...seen.values()];
}

/**
 * A size in binary units, labelled as such, matching the API's limits (2 GiB is 2 * 1024 ** 3 bytes).
 *
 * @example
 * formatFileSize(10 * 1024 ** 3); // '10.0 GiB'
 */
export function formatFileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const units = ['KiB', 'MiB', 'GiB'];
  let value = bytes / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value.toFixed(1)} ${units[unit]}`;
}
