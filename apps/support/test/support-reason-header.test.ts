import { describe, expect, it } from 'vitest';
import { SUPPORT_REASON_HEADER } from '@rekey.dev/shared-types';
import { EMAIL_REASON_MAX, reasonHeaders } from '@/lib/support-reason';

describe('the reason header of a support action', () => {
  it('percent-encodes the reason so it survives an ASCII header and decodes to what was typed', () => {
    const typed = 'Verrouillé après un changement — 顧客からの依頼\r\nX-Injected: 1';
    const result = reasonHeaders(typed, true);
    if (!result.ok) throw new Error('expected a header');
    const value = result.headers[SUPPORT_REASON_HEADER]!;
    expect(value).toMatch(/^[\x21-\x7e]+$/);
    expect(decodeURIComponent(value)).toBe(typed);
  });

  it('trims, and sends no header for a blank reason the Application does not require', () => {
    expect(reasonHeaders('  locked out  ', true)).toMatchObject({ ok: true, reason: 'locked out' });
    expect(reasonHeaders('   ', false)).toEqual({ ok: true, reason: null, headers: {} });
    expect(reasonHeaders(null, false)).toEqual({ ok: true, reason: null, headers: {} });
  });

  it('refuses a blank reason when one is required, and one longer than the API accepts', () => {
    expect(reasonHeaders('', true)).toEqual({ ok: false, problem: 'missing' });
    expect(reasonHeaders('x'.repeat(501), false)).toEqual({ ok: false, problem: 'too-long' });
    expect(reasonHeaders('x'.repeat(500), false).ok).toBe(true);
    // The email actions carry the reason in their body too, which takes less.
    expect(reasonHeaders('x'.repeat(EMAIL_REASON_MAX + 1), false, EMAIL_REASON_MAX)).toEqual({ ok: false, problem: 'too-long' });
    expect(reasonHeaders('x'.repeat(EMAIL_REASON_MAX), false, EMAIL_REASON_MAX).ok).toBe(true);
  });
});
