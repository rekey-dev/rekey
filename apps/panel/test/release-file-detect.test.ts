/** A dropped file as the page's choices put it. Reading the name itself is tested with shared-types. */

import { describe, expect, it } from 'vitest';
import { detectInstaller, readSignatureText } from '@/lib/release-file-detect';

describe('placing a dropped file', () => {
  it('offers only a platform choice the page lists', () => {
    expect(detectInstaller('MyApp-1.4.0-arm64.dmg')).toEqual({ system: 'mac/arm64', format: 'dmg' });
    expect(detectInstaller('MyApp-1.4.0-universal.exe')).toEqual({ system: 'windows/x64', format: 'exe' });
    expect(detectInstaller('app-release.apk')).toEqual({ system: 'android/universal', format: 'apk' });
  });

  it('leaves the platform to the owner when the name gives none', () => {
    expect(detectInstaller('MyApp-1.4.0.zip')).toEqual({ system: '', format: 'zip' });
  });

  it('skips the files a build tool writes next to installers', () => {
    expect(detectInstaller('latest-mac.yml')).toBeNull();
    expect(detectInstaller('MyApp-1.4.0.dmg.blockmap')).toBeNull();
  });
});

describe('signatures', () => {
  it('keeps only text the API stores', () => {
    expect(readSignatureText('  untrusted comment: x\nRWQ=\n')).toBe('untrusted comment: x\nRWQ=');
    expect(readSignatureText('\u0089PNG\u0000binary')).toBeNull();
    expect(readSignatureText('a'.repeat(4097))).toBeNull();
    expect(readSignatureText('   ')).toBeNull();
    expect(readSignatureText('untrusted comment: x\r\nRWQ=\r\n')).toBe('untrusted comment: x\nRWQ=');
  });
});
