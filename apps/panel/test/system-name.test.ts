import { describe, expect, it } from 'vitest';
import { systemName } from '../src/lib/system-name';

describe('the system a computer reported', () => {
  it('reads the same from the Node and Rust clients', () => {
    expect(['win32', 'windows'].map(systemName)).toEqual(['Windows', 'Windows']);
    expect(['darwin', 'macos'].map(systemName)).toEqual(['macOS', 'macOS']);
  });

  it('shows an unknown name as sent, and nothing for none', () => {
    expect(systemName('FreeBSD 14')).toBe('FreeBSD 14');
    expect(systemName(null)).toBeNull();
    expect(systemName(undefined)).toBeNull();
  });
});
