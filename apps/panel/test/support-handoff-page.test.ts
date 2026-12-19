/**
 * The page that carries a support portal sign-in code from the panel to the
 * portal: the code only ever travels in a POST body, to the portal's origin.
 */

import { describe, expect, it } from 'vitest';
import { handoffPage } from '@/lib/support-handoff-page';

describe('the page that posts a sign-in code to the support portal', () => {
  const code = 'c'.repeat(43);
  const nonce = 'bm9uY2Utbm9uY2U=';
  const action = 'https://support.example.com/acme/session/handoff';

  it('posts the code in a form body to the portal, and is never stored or referred', async () => {
    const res = handoffPage({ action, code, nonce });
    const html = await res.text();
    expect(html).toContain(`<form id="handoff" method="post" action="${action}">`);
    expect(html).toContain(`<input type="hidden" name="code" value="${code}">`);
    expect(html).toContain('Continue to support.example.com');
    // The code appears nowhere but the form field.
    expect(html.split(code)).toHaveLength(2);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(res.headers.get('referrer-policy')).toBe('no-referrer');
  });

  it('runs only its own nonce-marked script and style, and posts only to the portal', () => {
    const csp = handoffPage({ action, code, nonce }).headers.get('content-security-policy') ?? '';
    expect(csp.split('; ')).toEqual([
      "default-src 'none'",
      `script-src 'nonce-${nonce}'`,
      `style-src 'nonce-${nonce}'`,
      'form-action https://support.example.com',
      "base-uri 'none'",
      "frame-ancestors 'none'",
    ]);
  });

  it('escapes what it puts in the markup', async () => {
    const html = await handoffPage({ action: 'https://support.example.com/a"b/session/handoff', code, nonce }).text();
    expect(html).not.toContain('a"b');
  });
});
