import { describe, expect, it } from 'vitest';
import { compareVersions, isPrerelease } from '../src/modules/releases/release-version-order.js';

describe('release version order', () => {
  it('sorts by semantic version precedence, not by text', () => {
    const versions = ['1.10.0', '1.9.0', '1.10.0-beta.2', '1.10.0-beta.10', '1.10.0-alpha', '1.10.0-beta', '2.0.0', '1.10.0+build.7'];
    expect([...versions].sort(compareVersions)).toEqual([
      '1.9.0',
      '1.10.0-alpha',
      '1.10.0-beta',
      '1.10.0-beta.2',
      '1.10.0-beta.10',
      '1.10.0',
      '1.10.0+build.7',
      '2.0.0',
    ]);
    expect(compareVersions('1.0.0+a', '1.0.0+b')).toBe(0);
    expect(compareVersions('1.0.0-1', '1.0.0-alpha')).toBe(-1);
  });

  it('tells a pre-release from a release', () => {
    expect(isPrerelease('1.0.0-rc.1')).toBe(true);
    expect(isPrerelease('1.0.0')).toBe(false);
    expect(isPrerelease('1.0.0+build-7')).toBe(false);
  });
});
