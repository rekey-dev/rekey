import { describe, expect, it } from 'vitest';
import { nearMatchSearch } from '@/lib/customer-near-match';

describe('nearMatchSearch', () => {
  it('keeps the start of the address, which a typo further in leaves intact', () => {
    expect(nearMatchSearch('noah.fisher@example.com')).toBe('noah');
    expect(nearMatchSearch('noahh')).toBe('noah');
    expect(nearMatchSearch('u1@exmaple.com')).toBe('u1');
  });

  it('offers nothing when the retry would be the same search or too short to mean anything', () => {
    expect(nearMatchSearch('noah')).toBeNull();
    expect(nearMatchSearch('n@example.com')).toBeNull();
    expect(nearMatchSearch('')).toBeNull();
  });
});
