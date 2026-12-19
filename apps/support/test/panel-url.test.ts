import { describe, expect, it } from 'vitest';
import { panelHandoffUrl, panelSecurityUrl } from '@/lib/panel-url';

describe("the links to an agent's own account in the panel", () => {
  it('points at the panel when PANEL_URL is an address a browser can open, through its sign-in page', () => {
    expect(panelSecurityUrl('https://panel.example.com')).toBe('https://panel.example.com/login?next=%2Faccount%2Fsecurity');
    expect(panelSecurityUrl('https://example.com/panel/')).toBe('https://example.com/panel/login?next=%2Faccount%2Fsecurity');
    expect(panelSecurityUrl('http://localhost:3031')).toBe('http://localhost:3031/login?next=%2Faccount%2Fsecurity');
    expect(panelHandoffUrl('acme', 'a_b-c', 'https://panel.example.com/')).toBe(
      'https://panel.example.com/support-agent/handoff?slug=acme&binding=a_b-c',
    );
  });

  it('is left out when the address is unset, internal or not a web address', () => {
    expect(panelSecurityUrl(undefined)).toBeNull();
    expect(panelSecurityUrl('  ')).toBeNull();
    expect(panelSecurityUrl('http://panel:3031')).toBeNull();
    expect(panelSecurityUrl('javascript:alert(1)')).toBeNull();
    expect(panelSecurityUrl('panel.example.com')).toBeNull();
    expect(panelHandoffUrl('acme', 'x', 'http://panel:3031')).toBeNull();
  });
});
