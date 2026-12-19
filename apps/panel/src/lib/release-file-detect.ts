/**
 * What a dropped file is, as the panel's choices put it. The name is read by
 * the shared `guessInstaller` and `isBuildToolFile`; this adds the platform
 * choice the page's select offers. The owner can correct every
 * guess before uploading.
 */

import { guessInstaller, isBuildToolFile } from '@rekey.dev/shared-types';
import { RELEASE_SYSTEMS, type ReleaseFormat } from './release-form';

export interface DetectedInstaller {
  /** `platform/arch` as `RELEASE_SYSTEMS` lists it, or '' when the name gives no platform. */
  system: string;
  format: ReleaseFormat;
}

/**
 * The platform choice and installer type a file name points to. Null for
 * files a build tool writes next to installers, such as `latest.yml`. An
 * architecture the platform has no build for falls back to the platform's
 * first one, and Android without one is universal.
 *
 * @example
 * detectInstaller('MyApp-1.4.0-arm64.dmg'); // { system: 'mac/arm64', format: 'dmg' }
 * detectInstaller('latest-mac.yml');        // null
 */
export function detectInstaller(fileName: string): DetectedInstaller | null {
  if (isBuildToolFile(fileName)) return null;
  const { platform, arch, format } = guessInstaller(fileName);
  if (!platform) return { system: '', format };
  const wanted = platform === 'android' && arch === 'x64' && !/x64|x86[_-]64|amd64/i.test(fileName) ? 'universal' : arch;
  const exact = RELEASE_SYSTEMS.find((s) => s.value === `${platform}/${wanted}`);
  const fallback = RELEASE_SYSTEMS.find((s) => s.value.startsWith(`${platform}/`));
  return { system: (exact ?? fallback)?.value ?? '', format };
}

export { MAX_SIGNATURE_LENGTH, readSignatureText } from '@rekey.dev/shared-types';
