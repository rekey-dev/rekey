/**
 * The portal's XSS boundary.
 *
 * `safeCssColor` and `safeHttpUrl` are the only things standing between an
 * operator-supplied string and, respectively, an inline `style` attribute and
 * an `<img src>` on a page shown to that operator's paying customers
 * (`[slug]/layout.tsx`). React escapes the attribute value, so there is no
 * attribute breakout, but nothing stops extra CSS declarations riding along in
 * a colour, or a `javascript:` / `data:` URL in a logo.
 *
 * Everything here is a pure function, so this file needs no fixtures, no
 * network and no database.
 */

import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { brandScheme, brandTokens, followsColorScheme, safeCssColor, safeHttpUrl, supportLink } from '@/lib/config';
import { MUTED_TEXT } from '@/lib/checkout-format';

describe('safeCssColor', () => {
  it('accepts hex colours of every legal length', () => {
    expect(safeCssColor('#fff')).toBe('#fff');
    expect(safeCssColor('#0d9488')).toBe('#0d9488');
    expect(safeCssColor('#0d9488ff')).toBe('#0d9488ff');
  });

  it('accepts functional colour notations', () => {
    expect(safeCssColor('rgb(13, 148, 136)')).toBe('rgb(13, 148, 136)');
    expect(safeCssColor('rgba(13,148,136,0.5)')).toBe('rgba(13,148,136,0.5)');
    expect(safeCssColor('hsl(174 80% 32%)')).toBe('hsl(174 80% 32%)');
  });

  it('accepts bare named colours', () => {
    expect(safeCssColor('rebeccapurple')).toBe('rebeccapurple');
  });

  it('trims surrounding whitespace rather than rejecting it', () => {
    expect(safeCssColor('  #abc  ')).toBe('#abc');
  });

  // The reason this function exists: a value the browser would happily parse
  // as MORE than one declaration.
  it('rejects a colour that smuggles extra declarations', () => {
    expect(safeCssColor('red;display:none')).toBeUndefined();
    expect(safeCssColor('red; background: url(https://evil.example/x)')).toBeUndefined();
  });

  it('rejects url() and var() payloads', () => {
    expect(safeCssColor('url(https://evil.example/track.png)')).toBeUndefined();
    expect(safeCssColor('var(--anything)')).toBeUndefined();
  });

  it('rejects a closing brace that would escape the rule', () => {
    expect(safeCssColor('#fff}html{display:none')).toBeUndefined();
  });

  it('rejects keywords that paint nothing or inherit, in any case', () => {
    for (const keyword of ['transparent', 'currentColor', 'CURRENTCOLOR', 'inherit', 'Initial', 'unset', 'revert', 'revert-layer']) {
      expect(safeCssColor(keyword)).toBeUndefined();
    }
  });

  it('returns undefined for empty and missing input so the caller can skip it', () => {
    expect(safeCssColor(undefined)).toBeUndefined();
    expect(safeCssColor('')).toBeUndefined();
    // Whitespace-only trims to empty, which is not a colour.
    expect(safeCssColor('   ')).toBeUndefined();
  });
});

describe('brandTokens', () => {
  it('keeps brand colours the portal text stays readable on', () => {
    expect(brandTokens({ primaryColor: '#0f766e', backgroundColor: '#fafafa', surfaceColor: '#ffffff' })).toEqual({
      '--color-primary': '#0f766e',
      '--color-primary-hover': 'color-mix(in srgb, #0f766e 85%, black)',
      '--color-bg': '#fafafa',
      '--color-surface': '#ffffff',
    });
  });

  it('checks surfaces against the muted text colour the pages actually use', () => {
    const shared = readFileSync(fileURLToPath(new URL('../src/app/shared-tokens.css', import.meta.url)), 'utf8');
    const globals = readFileSync(fileURLToPath(new URL('../src/app/(portal)/globals.css', import.meta.url)), 'utf8');
    expect(/--rk-muted-fg:\s*([^;]+);/.exec(shared)?.[1]).toBe(MUTED_TEXT);
    expect(globals.split('@media (prefers-color-scheme: dark)')[0]).toContain('--color-muted-fg: var(--rk-muted-fg);');
  });

  it('keeps a dark background and switches the page to the dark scheme', () => {
    expect(brandTokens({ backgroundColor: '#111111' })).toEqual({ '--color-bg': '#111111' });
    expect(brandScheme({ backgroundColor: '#111111' })).toBe('dark');
    expect(brandScheme({ backgroundColor: '#fafafa' })).toBe('light');
    expect(brandScheme({})).toBe('auto');
  });

  it('keeps a light accent on a dark background, and drops one too dim for it', () => {
    expect(brandTokens({ backgroundColor: '#121212', primaryColor: 'rgb(129 140 248/1)' })).toEqual({
      '--color-bg': '#121212',
      '--color-primary': 'rgb(129 140 248/1)',
      '--color-primary-hover': 'color-mix(in srgb, rgb(129 140 248/1) 85%, white)',
    });
    expect(brandTokens({ backgroundColor: '#121212', primaryColor: 'rgb(99 102 241/1)' })).toEqual({ '--color-bg': '#121212' });
  });

  it('keeps an accent the API accepts on a dark background, as a fill with white text', () => {
    // #7c3aed carries white text at 5.7:1 but reads too dim as text on #0d0b1a.
    expect(brandTokens({ backgroundColor: '#0d0b1a', primaryColor: '#7c3aed' })).toEqual({
      '--color-bg': '#0d0b1a',
      '--color-primary': '#7c3aed',
      '--color-primary-hover': 'color-mix(in srgb, #7c3aed 85%, black)',
      '--color-primary-fg': '#ffffff',
      '--color-focus': 'var(--color-fg)',
    });
  });

  it('drops a dark accent that would vanish into a dark background, keeping the default', () => {
    // #111827 carries white text but stands about 1.1:1 off #0d0b1a and the dark surface.
    expect(brandTokens({ backgroundColor: '#0d0b1a', primaryColor: '#111827' })).toEqual({ '--color-bg': '#0d0b1a' });
    // Fine on the default surface, but too close to a surface the operator chose.
    expect(brandTokens({ backgroundColor: '#0d0b1a', surfaceColor: '#3b0764', primaryColor: '#7c3aed' })).toEqual({
      '--color-bg': '#0d0b1a',
      '--color-surface': '#3b0764',
    });
  });

  it('drops a primary too faint for white button text', () => {
    expect(brandTokens({ primaryColor: '#ffeb3b' })).toEqual({});
  });

  it('drops a primary too faint against the chosen surface', () => {
    expect(brandTokens({ primaryColor: '#0f766e', surfaceColor: '#d4d4d4' })).toEqual({ '--color-surface': '#d4d4d4' });
  });

  it('reads opaque rgb() and falls back for colours the contrast check cannot read', () => {
    expect(brandTokens({ primaryColor: 'rgb(15, 118, 110)' })).toEqual({
      '--color-primary': 'rgb(15, 118, 110)',
      '--color-primary-hover': 'color-mix(in srgb, rgb(15, 118, 110) 85%, black)',
    });
    expect(brandTokens({ primaryColor: 'rgb(15 118 110 / 0.5)', backgroundColor: 'rebeccapurple', surfaceColor: 'white' })).toEqual({});
  });
});

describe('followsColorScheme', () => {
  it('follows a dark preference only when the operator set no colour and no logo, even one the contrast check refused', () => {
    expect(followsColorScheme({ displayName: 'Acme', tagline: 'Notes' })).toBe(true);
    // A logo was previewed on a light page; a dark logo would vanish on a dark one.
    expect(followsColorScheme({ logoUrl: 'https://acme.test/logo.png' })).toBe(false);
    expect(brandScheme({ logoUrl: 'https://acme.test/logo.png' })).toBe('light');
    expect(followsColorScheme({ primaryColor: '#0f766e' })).toBe(false);
    expect(followsColorScheme({ backgroundColor: '#111111' })).toBe(false);
    expect(followsColorScheme({ surfaceColor: '#ffffff' })).toBe(false);
  });
});

describe('safeHttpUrl', () => {
  it('accepts absolute http and https URLs', () => {
    expect(safeHttpUrl('https://cdn.example.com/logo.png')).toBe('https://cdn.example.com/logo.png');
    expect(safeHttpUrl('http://example.com/a.png')).toBe('http://example.com/a.png');
  });

  it('rejects javascript: and data: URLs', () => {
    expect(safeHttpUrl('javascript:alert(1)')).toBeUndefined();
    expect(safeHttpUrl('data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=')).toBeUndefined();
  });

  it('rejects other schemes an operator could point a customer at', () => {
    expect(safeHttpUrl('file:///etc/passwd')).toBeUndefined();
    expect(safeHttpUrl('ftp://example.com/logo.png')).toBeUndefined();
  });

  it('rejects relative and unparseable values', () => {
    expect(safeHttpUrl('/logo.png')).toBeUndefined();
    expect(safeHttpUrl('not a url')).toBeUndefined();
    expect(safeHttpUrl(undefined)).toBeUndefined();
    expect(safeHttpUrl('')).toBeUndefined();
  });

  // Leading whitespace is a classic scheme-filter bypass; this one trims first.
  it('trims before parsing', () => {
    expect(safeHttpUrl('  https://example.com/a.png ')).toBe('https://example.com/a.png');
    expect(safeHttpUrl('  javascript:alert(1)')).toBeUndefined();
  });
});

describe('supportLink', () => {
  it('prefers a valid supportUrl over supportEmail', () => {
    expect(supportLink({ supportUrl: 'https://help.example.com', supportEmail: 'a@b.com' }))
      .toBe('https://help.example.com/');
  });

  it('falls back to mailto: when the URL is unusable', () => {
    expect(supportLink({ supportUrl: 'javascript:alert(1)', supportEmail: 'a@b.com' }))
      .toBe('mailto:a@b.com');
  });

  it('returns undefined when neither is usable, so the caller hides the link', () => {
    expect(supportLink({})).toBeUndefined();
    expect(supportLink({ supportEmail: 'not-an-email' })).toBeUndefined();
  });
});
