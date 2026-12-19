import { describe, expect, it } from 'vitest';
import { guessInstaller, isBuildToolFile, safeFileName, signedFileName } from '../src/release-files.js';

describe('installer from its file name', () => {
  it.each([
    ['MyApp Setup 1.4.0.exe', { platform: 'windows', arch: 'x64', format: 'exe' }],
    ['MyApp_1.4.0_x64-setup.exe', { platform: 'windows', arch: 'x64', format: 'exe' }],
    ['MyApp-1.4.0-ia32.msi', { platform: 'windows', arch: 'ia32', format: 'msi' }],
    ['MyApp-1.4.0-arm64.dmg', { platform: 'mac', arch: 'arm64', format: 'dmg' }],
    ['MyApp_1.4.0_universal.dmg', { platform: 'mac', arch: 'universal', format: 'dmg' }],
    ['MyApp-1.4.0-arm64-mac.zip', { platform: 'mac', arch: 'arm64', format: 'zip' }],
    ['MyApp_universal.app.tar.gz', { platform: 'mac', arch: 'universal', format: 'tar.gz' }],
    ['MyApp.app.tar.gz', { platform: 'mac', arch: 'x64', format: 'tar.gz' }],
    ['MyApp_1.4.0_amd64.AppImage.tar.gz', { platform: 'linux', arch: 'x64', format: 'tar.gz' }],
    ['MyApp_1.4.0_x64-setup.nsis.zip', { platform: 'windows', arch: 'x64', format: 'zip' }],
    ['MyApp_1.4.0_x64_en-US.msi.zip', { platform: 'windows', arch: 'x64', format: 'zip' }],
    ['MyApp-1.4.0.tar.gz', { platform: null, arch: 'x64', format: 'tar.gz' }],
    ['MyApp-1.4.0.AppImage', { platform: 'linux', arch: 'x64', format: 'appimage' }],
    ['myapp_1.4.0_aarch64.AppImage', { platform: 'linux', arch: 'arm64', format: 'appimage' }],
    ['myapp_1.4.0_amd64.deb', { platform: 'linux', arch: 'x64', format: 'deb' }],
    ['myapp-1.4.0.x86_64.rpm', { platform: 'linux', arch: 'x64', format: 'rpm' }],
    ['myapp-1.4.0-linux-armv7l.tar.gz', { platform: 'linux', arch: 'armv7l', format: 'tar.gz' }],
    ['app-release.apk', { platform: 'android', arch: 'x64', format: 'apk' }],
    ['notes.txt', { platform: null, arch: 'x64', format: 'other' }],
  ])('%s', (name, guess) => {
    expect(guessInstaller(name)).toEqual(guess);
  });

  it('pairs a detached signature with the file it signs', () => {
    expect(signedFileName('MyApp_1.4.0_x64-setup.exe.sig')).toBe('MyApp_1.4.0_x64-setup.exe');
    expect(signedFileName('MyApp-1.4.0.dmg.ASC')).toBe('MyApp-1.4.0.dmg');
    expect(signedFileName('MyApp-1.4.0.dmg')).toBeNull();
  });

  it('stores a name with spaces or a path the way the API keys it', () => {
    expect(safeFileName('MyApp Setup 1.4.0.exe')).toBe('MyApp-Setup-1.4.0.exe');
    expect(safeFileName('../build/My App.dmg')).toBe('My-App.dmg');
    expect(safeFileName('...')).toBe('file');
  });

  it('tells build-tool output from installers', () => {
    for (const name of ['latest.yml', 'latest-mac.yml', 'builder-debug.yml', 'MyApp Setup 1.4.0.exe.blockmap']) {
      expect(isBuildToolFile(name)).toBe(true);
    }
    expect(isBuildToolFile('MyApp-1.4.0-arm64.dmg')).toBe(false);
  });
});
