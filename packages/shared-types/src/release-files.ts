/**
 * Release file names and signatures, read the same way by the API, the panel
 * and the CLI: what an installer is from its name, so a person or a CI job can
 * drop a folder of builds and have each one land on the right platform; the
 * name Rekey stores it under; and the signature text it keeps.
 */

export const RELEASE_PLATFORMS = ['windows', 'mac', 'linux', 'android'] as const;
export const RELEASE_ARCHES = ['x64', 'arm64', 'ia32', 'armv7l', 'universal'] as const;
export const RELEASE_FORMATS = ['exe', 'msi', 'dmg', 'zip', 'pkg', 'appimage', 'deb', 'rpm', 'apk', 'aab', 'tar.gz', 'other'] as const;
export type ReleasePlatformName = (typeof RELEASE_PLATFORMS)[number];
export type ReleaseArchName = (typeof RELEASE_ARCHES)[number];
export type ReleaseFormatName = (typeof RELEASE_FORMATS)[number];

export interface InstallerGuess {
  /** Null when the name does not say, as for a `.zip` with no platform in it. */
  platform: ReleasePlatformName | null;
  arch: ReleaseArchName;
  format: ReleaseFormatName;
}

const PLATFORM_OF_FORMAT: Partial<Record<ReleaseFormatName, ReleasePlatformName>> = {
  exe: 'windows',
  msi: 'windows',
  dmg: 'mac',
  pkg: 'mac',
  appimage: 'linux',
  deb: 'linux',
  rpm: 'linux',
  apk: 'android',
  aab: 'android',
};

/** Tauri's updater bundles, whose last extension names no platform. */
const PLATFORM_OF_UPDATER_BUNDLE: ReadonlyArray<[suffix: string, platform: ReleasePlatformName]> = [
  ['.app.tar.gz', 'mac'],
  ['.appimage.tar.gz', 'linux'],
  ['.nsis.zip', 'windows'],
  ['.msi.zip', 'windows'],
];

/** Words split on anything but letters and digits, so `x86_64` and `-arm64.` both match whole. */
function words(name: string): Set<string> {
  return new Set(name.toLowerCase().replace(/x86_64/g, 'x64').split(/[^a-z0-9]+/));
}

function formatOf(lower: string): ReleaseFormatName {
  if (lower.endsWith('.tar.gz')) return 'tar.gz';
  const extension = lower.slice(lower.lastIndexOf('.') + 1);
  return RELEASE_FORMATS.find((format) => format === extension) ?? 'other';
}

/**
 * The platform, architecture and installer kind a file name says.
 * Architecture defaults to `x64`, as build tools leave it out of that name.
 *
 * @example
 * guessInstaller('MyApp-1.4.0-arm64.dmg'); // { platform: 'mac', arch: 'arm64', format: 'dmg' }
 * guessInstaller('MyApp_1.4.0_x64-setup.exe'); // { platform: 'windows', arch: 'x64', format: 'exe' }
 */
export function guessInstaller(fileName: string): InstallerGuess {
  const lower = fileName.toLowerCase();
  const format = formatOf(lower);
  const w = words(lower);
  const named = (...candidates: string[]) => candidates.some((c) => w.has(c));
  const platform =
    PLATFORM_OF_FORMAT[format] ??
    PLATFORM_OF_UPDATER_BUNDLE.find(([suffix]) => lower.endsWith(suffix))?.[1] ??
    (named('mac', 'macos', 'darwin', 'osx')
      ? 'mac'
      : named('win', 'windows', 'win32', 'win64')
        ? 'windows'
        : named('linux')
          ? 'linux'
          : named('android')
            ? 'android'
            : null);
  const arch: ReleaseArchName = named('universal')
    ? 'universal'
    : named('arm64', 'aarch64')
      ? 'arm64'
      : named('armv7l', 'armv7', 'armhf')
        ? 'armv7l'
        : named('ia32', 'i386', 'i686', 'x86', 'win32')
          ? 'ia32'
          : 'x64';
  return { platform, arch, format };
}

/**
 * The installer a detached signature file belongs to: `App.exe.sig` and
 * `App.exe.asc` sign `App.exe`. Null for any other name.
 *
 * @example
 * signedFileName('MyApp_1.4.0_x64-setup.exe.sig'); // 'MyApp_1.4.0_x64-setup.exe'
 */
export function signedFileName(fileName: string): string | null {
  const match = /^(.+)\.(sig|asc)$/i.exec(fileName);
  return match ? match[1]! : null;
}

/**
 * The name Rekey stores an uploaded file under: letters, digits, dot, dash
 * and underscore only, so the object key needs no URL encoding and can hold
 * no path. Compare a local file with a stored one through this.
 *
 * @example
 * safeFileName('../My App Setup 1.4.0.exe'); // 'My-App-Setup-1.4.0.exe'
 */
export function safeFileName(fileName: string): string {
  const last = fileName.split(/[/\\]/).pop() ?? '';
  const safe = last.replace(/[^A-Za-z0-9._-]/g, '-').replace(/^[.-]+/, '').slice(-180);
  return safe === '' ? 'file' : safe;
}

/** Files electron-builder and similar tools write next to installers: update feeds, block maps, build logs. */
const BUILD_TOOL_FILES = /\.(ya?ml|blockmap|json|txt|md)$/i;

/**
 * Whether a file is build-tool output that sits next to installers but is
 * not one, such as `latest-mac.yml` or `MyApp.exe.blockmap`.
 *
 * @example
 * isBuildToolFile('latest.yml');           // true
 * isBuildToolFile('MyApp-1.4.0-arm64.dmg'); // false
 */
export function isBuildToolFile(fileName: string): boolean {
  return BUILD_TOOL_FILES.test(fileName);
}

/** The API keeps up to this many characters of a signature. */
export const MAX_SIGNATURE_LENGTH = 4096;

/**
 * A signature as the API keeps it: printable ASCII and line breaks, trimmed,
 * at most 4096 characters. Null for anything else, such as a binary `.sig`.
 *
 * @example
 * readSignatureText('untrusted comment: signature\nRWQ...\n'); // 'untrusted comment: signature\nRWQ...'
 */
export function readSignatureText(text: string): string | null {
  // A form posts a textarea's line breaks as CRLF; the file had LF, and a verifier may compare bytes.
  const trimmed = text.replace(/\r\n/g, '\n').trim();
  if (trimmed === '' || trimmed.length > MAX_SIGNATURE_LENGTH) return null;
  return /^[\x20-\x7e\r\n\t]+$/.test(trimmed) ? trimmed : null;
}
