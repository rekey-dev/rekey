/**
 * An Application's look, checked again before it reaches a `style` attribute
 * or an `<img>`. The API validates both when the operator saves them; this app
 * does not rely on that, because a value that slipped through would be markup
 * on a page where support staff act on customer accounts.
 */

/** The same shapes `safeColor` accepts in `apps/api/src/lib/branding.ts`. */
const HEX = /^#[0-9a-fA-F]{3,8}$/;
const FUNCTIONAL = /^(rgb|rgba|hsl|hsla)\([0-9.,%\s/]+\)$/i;

/**
 * A CSS colour safe to put in a custom property, or null.
 *
 * @example
 * safeAccent('#0d9488'); // '#0d9488'
 * safeAccent('red;background:url(x)'); // null
 */
export function safeAccent(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const s = value.trim();
  return HEX.test(s) || FUNCTIONAL.test(s) ? s : null;
}

/**
 * An absolute https URL for the logo, or null. `http:`, `data:` and
 * `javascript:` are all null.
 *
 * @example
 * safeLogoUrl('https://cdn.example.com/logo.png'); // the same URL
 */
export function safeLogoUrl(value: unknown): string | null {
  if (typeof value !== 'string' || value.length > 2048) return null;
  try {
    const url = new URL(value.trim());
    return url.protocol === 'https:' ? url.href : null;
  } catch {
    return null;
  }
}

/** The 6-digit form of a 3, 4, 6 or 8 digit hex colour, alpha dropped. Null for anything else. */
function hexRgb(color: string): [number, number, number] | null {
  if (!HEX.test(color)) return null;
  const digits = color.slice(1);
  const full =
    digits.length === 3 || digits.length === 4
      ? digits.slice(0, 3).replace(/./g, (c) => c + c)
      : digits.length === 6 || digits.length === 8
        ? digits.slice(0, 6)
        : null;
  if (full === null) return null;
  return [0, 2, 4].map((i) => parseInt(full.slice(i, i + 2), 16)) as [number, number, number];
}

function luminance([r, g, b]: [number, number, number]): number {
  const channel = (v: number): number => {
    const s = v / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b);
}

/**
 * The label colour that reads on an accent fill: white or ink, whichever has
 * the higher contrast. Null when the accent is not a hex colour, in which case
 * the caller keeps the default accent rather than guess a label for it.
 *
 * @example
 * accentLabel('#0f766e'); // '#ffffff'
 * accentLabel('#fde047'); // '#0a0a0a'
 */
export function accentLabel(accent: string): '#ffffff' | '#0a0a0a' | null {
  const rgb = hexRgb(accent);
  if (rgb === null) return null;
  const l = luminance(rgb);
  const onWhite = 1.05 / (l + 0.05);
  const onInk = (l + 0.05) / (luminance([10, 10, 10]) + 0.05);
  return onWhite >= onInk ? '#ffffff' : '#0a0a0a';
}

function contrast(a: [number, number, number], b: [number, number, number]): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x) as [number, number];
  return (hi + 0.05) / (lo + 0.05);
}

function toHex(rgb: readonly number[]): string {
  return `#${rgb.map((v) => v.toString(16).padStart(2, '0')).join('')}`;
}

/** The surfaces the portal draws text on, in its light and dark themes (`--color-surface` in globals.css). */
export const SURFACE_LIGHT = '#ffffff';
export const SURFACE_DARK = '#0f0f13';

/**
 * The accent, moved towards ink or white only as far as it takes to read as
 * text on `background` (WCAG contrast `min`, 4.5:1 by default). A link or a
 * focus ring in an Application's own colour stays that colour when it reads,
 * and a pale one is darkened on a light page rather than vanishing into it.
 * Null when either colour is not hex.
 *
 * @example
 * readableOn('#0f766e', '#ffffff'); // '#0f766e', already readable
 * readableOn('#fde047', '#ffffff'); // a dark yellow-brown that reads on white
 */
export function readableOn(accent: string, background: string, min = 4.5): string | null {
  const rgb = hexRgb(accent);
  const bg = hexRgb(background);
  if (rgb === null || bg === null) return null;
  const toward = luminance(bg) > 0.5 ? [0, 0, 0] : [255, 255, 255];
  for (let step = 0; step <= 20; step++) {
    const t = step / 20;
    const mixed = rgb.map((c, i) => Math.round(c + (toward[i]! - c) * t)) as [number, number, number];
    if (contrast(mixed, bg) >= min) return toHex(mixed);
  }
  return toHex(toward);
}

/**
 * The custom properties that put an Application's colour on the portal, or an
 * empty object when it has none this app can label legibly. The element that
 * carries them also carries `data-accent`, so globals.css can pick the link
 * and focus colour for the visitor's theme (`--color-link`).
 */
export function accentStyle(primaryColor: unknown): Record<string, string> {
  const accent = safeAccent(primaryColor);
  if (accent === null) return {};
  const label = accentLabel(accent);
  if (label === null) return {};
  return {
    '--color-primary': accent,
    '--color-primary-hover': `color-mix(in srgb, ${accent} 85%, ${label === '#ffffff' ? '#000000' : '#ffffff'})`,
    '--color-primary-fg': label,
    '--accent-ink-light': readableOn(accent, SURFACE_LIGHT)!,
    '--accent-ink-dark': readableOn(accent, SURFACE_DARK)!,
  };
}
