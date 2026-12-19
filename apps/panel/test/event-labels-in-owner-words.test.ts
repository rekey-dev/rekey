/**
 * Audit log and Activity event labels come from `@rekey.dev/shared-types` in
 * the API's words. The panel shows each one in the owner's words.
 */

import { SECURITY_EVENT_TYPES } from '@rekey.dev/shared-types';
import { describe, expect, it } from 'vitest';
import { eventTypeOptions, humanizeEventType } from '@/lib/security-events';
import { REPLACED_WORDS } from './owner-facing-text';

describe('security event labels in the panel', () => {
  it('say Product, Customer, What is included and Team account', () => {
    const offenders = SECURITY_EVENT_TYPES.map(humanizeEventType).filter((label) => REPLACED_WORDS.test(label));
    expect(offenders).toEqual([]);
    expect(humanizeEventType('user.signed_in')).toBe('Customer signed in');
  });

  it('offer the same words in the Event type filter', () => {
    const labels = eventTypeOptions().map((o) => o.label);
    expect(labels).toHaveLength(SECURITY_EVENT_TYPES.length);
    expect(labels.filter((label) => REPLACED_WORDS.test(label))).toEqual([]);
  });
});
