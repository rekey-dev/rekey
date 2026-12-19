/**
 * The installers a signed-in customer's licences allow, and which one this
 * visitor's computer wants.
 */

import 'server-only';
import { describeClientUserAgent } from '@rekey.dev/shared-types';
import type { PortalConfig } from './config';
import { customerCall } from './customer-call';

export type DownloadPlatform = 'windows' | 'mac' | 'linux' | 'android';

export interface AccountDownload {
  platform: DownloadPlatform;
  arch: string;
  format: string;
  version: string;
  fileName: string;
  size: number;
  releaseDate: string;
  downloadToken: string;
}

/** The `?error=` home shows when a download link could not be followed. */
export const DOWNLOAD_UNAVAILABLE = 'download_unavailable';

export const PLATFORM_NAME: Record<DownloadPlatform, string> = {
  windows: 'Windows',
  mac: 'macOS',
  linux: 'Linux',
  android: 'Android',
};

/** The installers, or an empty list when there are none or they cannot be read: home then stays as it was. */
export async function accountDownloads(config: PortalConfig, accessToken: string): Promise<AccountDownload[]> {
  if (!config.billingEnabled) return [];
  const result = await customerCall<{ items: AccountDownload[] }>(config, accessToken, 'GET', '/api/v1/users/me/releases');
  return result.ok ? result.data.items : [];
}

/**
 * The desktop system a User-Agent names, or null for a phone, a tablet or
 * anything unrecognised.
 *
 * @example
 * visitorPlatform('Mozilla/5.0 (Windows NT 10.0; Win64; x64) ...'); // 'windows'
 */
export function visitorPlatform(userAgent: string | null): DownloadPlatform | null {
  const os = userAgent ? describeClientUserAgent(userAgent).os : null;
  if (os === 'Windows') return 'windows';
  if (os === 'macOS') return 'mac';
  if (os === 'Linux') return 'linux';
  return null;
}

/** The portal's own link for one installer; it resolves the token through the API at click time. */
export function downloadHref(slug: string, item: AccountDownload): string {
  return `/${slug}/download/${encodeURIComponent(item.downloadToken)}/${encodeURIComponent(item.fileName)}`;
}

/**
 * `Download for macOS`, with whatever tells it apart from the system's other
 * installers: the architecture, the format, or both.
 *
 * @example
 * downloadLabel(msi, [msi, zip]); // 'Download for Windows (msi)'
 */
export function downloadLabel(item: AccountDownload, samePlatform: readonly AccountDownload[]): string {
  const arches = new Set(samePlatform.map((other) => other.arch)).size > 1;
  const formats = samePlatform.some((other) => other.arch === item.arch && other.format !== item.format);
  const detail = [arches && item.arch, formats && item.format].filter(Boolean).join(', ');
  return `Download for ${PLATFORM_NAME[item.platform]}${detail ? ` (${detail})` : ''}`;
}

export function fileSize(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  if (bytes >= 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${bytes} bytes`;
}
