import { describe, expect, it } from 'vitest';
import { accentLabel, accentStyle, readableOn, safeAccent, safeLogoUrl } from '@/lib/branding';

describe("an Application's colour on the portal", () => {
  it('accepts hex and functional colours', () => {
    expect(safeAccent('#0d9488')).toBe('#0d9488');
    expect(safeAccent(' rgb(13, 148, 136) ')).toBe('rgb(13, 148, 136)');
  });

  it('refuses anything that could carry more than a colour into a style', () => {
    expect(safeAccent('red;background:url(https://x.example/a)')).toBeNull();
    expect(safeAccent('#0d9488;}body{display:none')).toBeNull();
    expect(safeAccent('url(javascript:alert(1))')).toBeNull();
    expect(safeAccent('var(--color-bg)')).toBeNull();
    expect(safeAccent(null)).toBeNull();
  });

  it('labels a dark accent in white and a light one in ink', () => {
    expect(accentLabel('#0f766e')).toBe('#ffffff');
    expect(accentLabel('#fde047')).toBe('#0a0a0a');
    expect(accentLabel('#000')).toBe('#ffffff');
  });

  it('keeps the default accent when it cannot choose a legible label', () => {
    expect(accentStyle('rgb(13, 148, 136)')).toEqual({});
    expect(accentStyle('not a colour')).toEqual({});
    expect(accentStyle('#0f766e')).toMatchObject({ '--color-primary': '#0f766e', '--color-primary-fg': '#ffffff' });
  });
  it('draws links and focus rings in the accent only where it reads on the page', () => {
    // Already readable: unchanged.
    expect(readableOn('#0f766e', '#ffffff')).toBe('#0f766e');
    // A pale accent is darkened on the light surface and kept on the dark one.
    const onLight = readableOn('#fde047', '#ffffff')!;
    expect(onLight).not.toBe('#fde047');
    expect(contrast(onLight, '#ffffff')).toBeGreaterThanOrEqual(4.5);
    expect(readableOn('#fde047', '#111111')).toBe('#fde047');
    // A dark accent is lightened on the dark surface.
    expect(contrast(readableOn('#1e3a8a', '#111111')!, '#111111')).toBeGreaterThanOrEqual(4.5);
    expect(accentStyle('#fde047')).toMatchObject({ '--accent-ink-light': onLight, '--accent-ink-dark': '#fde047' });
  });
});

/** WCAG contrast of two 6-digit hex colours, written out here so the test does not borrow the code it checks. */
function contrast(a: string, b: string): number {
  const lum = (hex: string): number => {
    const [r, g, bl] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255).map((s) => (s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4));
    return 0.2126 * r! + 0.7152 * g! + 0.0722 * bl!;
  };
  const [hi, lo] = [lum(a), lum(b)].sort((x, y) => y - x);
  return (hi! + 0.05) / (lo! + 0.05);
}

describe("an Application's logo on the portal", () => {
  it('is shown only from an https address', () => {
    expect(safeLogoUrl('https://cdn.example.com/logo.png')).toBe('https://cdn.example.com/logo.png');
    expect(safeLogoUrl('http://cdn.example.com/logo.png')).toBeNull();
    expect(safeLogoUrl('javascript:alert(1)')).toBeNull();
    expect(safeLogoUrl('data:image/svg+xml,<svg onload=alert(1)>')).toBeNull();
    expect(safeLogoUrl('/logo.png')).toBeNull();
  });
});
