/**
 * The answer Tauri's updater plugin reads from a dynamic endpoint: which file
 * and signature this OS and architecture install, keyed `{os}-{arch}` and
 * `{os}-{arch}-{installer}`. The plugin looks for the installer key the app
 * was bundled as first, then the plain one.
 */

import type { Release } from '@prisma/client';
import { decodedFileName, type RELEASE_ARCHES } from './release-schemas.js';

const TAURI_OS_PLATFORM = { windows: 'windows', darwin: 'mac', linux: 'linux' } as const;
const TAURI_ARCH = { x86_64: 'x64', aarch64: 'arm64', i686: 'ia32', armv7: 'armv7l' } as const satisfies Record<
  string,
  (typeof RELEASE_ARCHES)[number]
>;

type TauriOs = keyof typeof TAURI_OS_PLATFORM;

/**
 * The files the updater can install, by the end of their name: the bare
 * bundles `createUpdaterArtifacts: true` writes and the archives `"v1Compatible"`
 * writes. The first installer of an OS is also served under the plain key.
 */
const UPDATER_BUNDLES: Record<TauriOs, ReadonlyArray<[installer: string, suffixes: readonly string[]]>> = {
  windows: [
    ['nsis', ['.exe', '.nsis.zip']],
    ['msi', ['.msi', '.msi.zip']],
  ],
  darwin: [['app', ['.app.tar.gz']]],
  linux: [
    ['appimage', ['.appimage', '.appimage.tar.gz']],
    ['deb', ['.deb']],
    ['rpm', ['.rpm']],
  ],
};

export interface TauriTarget {
  os: TauriOs;
  /** As Tauri spells it, for the platform keys. */
  tauriArch: string;
  platform: (typeof TAURI_OS_PLATFORM)[TauriOs];
  arch: (typeof TAURI_ARCH)[keyof typeof TAURI_ARCH];
}

/**
 * Tauri's `{{target}}` and `{{arch}}` as a Rekey platform and architecture,
 * or null for an OS or architecture Rekey has no releases for.
 *
 * @example
 * tauriTarget('darwin', 'aarch64'); // { os: 'darwin', tauriArch: 'aarch64', platform: 'mac', arch: 'arm64' }
 */
export function tauriTarget(os: string, tauriArch: string): TauriTarget | null {
  if (!Object.hasOwn(TAURI_OS_PLATFORM, os) || !Object.hasOwn(TAURI_ARCH, tauriArch)) return null;
  const known = os as TauriOs;
  return { os: known, tauriArch, platform: TAURI_OS_PLATFORM[known], arch: TAURI_ARCH[tauriArch as keyof typeof TAURI_ARCH] };
}

export interface TauriPlatformEntry {
  signature: string;
  url: string;
}

/**
 * The `platforms` object for one target from the files of the offered
 * version. A file with no signature is left out, because Tauri refuses an
 * update it cannot verify. A macOS `universal` build serves both
 * architectures, and a build for the exact architecture wins over it.
 *
 * @example
 * tauriPlatforms(files, tauriTarget('windows', 'x86_64')!, (release) => linkTo(release));
 * // { 'windows-x86_64-nsis': {...}, 'windows-x86_64': {...}, 'windows-x86_64-msi': {...} }
 */
export function tauriPlatforms(
  files: readonly Release[],
  target: TauriTarget,
  urlOf: (release: Release) => string,
): Record<string, TauriPlatformEntry> {
  const signed = files.filter((file) => file.signature !== null && file.platform === target.platform);
  const candidates = [
    ...signed.filter((file) => file.arch === target.arch),
    ...(target.os === 'darwin' ? signed.filter((file) => file.arch === 'universal') : []),
  ];
  const key = `${target.os}-${target.tauriArch}`;
  const platforms: Record<string, TauriPlatformEntry> = {};
  for (const [installer, suffixes] of UPDATER_BUNDLES[target.os]) {
    const file = candidates.find((candidate) => suffixes.some((suffix) => decodedFileName(candidate).toLowerCase().endsWith(suffix)));
    if (!file) continue;
    const entry = { signature: tauriSignature(file.signature!), url: urlOf(file) };
    platforms[`${key}-${installer}`] = entry;
    platforms[key] ??= entry;
  }
  return platforms;
}

/**
 * Tauri base64-decodes the signature before parsing it, so a `.sig` stored as
 * minisign's own text (what the `minisign` command writes) is sent encoded.
 *
 * @example
 * tauriSignature('untrusted comment: ...\nRUQ...'); // 'dW50cnVzdGVk...'
 */
export function tauriSignature(stored: string): string {
  const text = stored.trim();
  return text.startsWith('untrusted comment:') ? Buffer.from(`${text}\n`).toString('base64') : text;
}

/** The response body: Tauri reads `version`, `notes`, `pub_date` and `platforms`; `minimumVersion` is Rekey's, read from `rawJson`. */
export function tauriUpdate(files: readonly Release[], platforms: Record<string, TauriPlatformEntry>, minimumVersion: string | null) {
  const [first] = files;
  if (!first) throw new Error('tauriUpdate needs at least one release');
  return {
    version: first.version,
    ...(first.notes !== null && { notes: first.notes }),
    pub_date: new Date(Math.min(...files.map((file) => file.releaseDate.getTime()))).toISOString(),
    platforms,
    minimumVersion,
  };
}
