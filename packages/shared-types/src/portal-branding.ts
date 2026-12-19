/**
 * The rules an operator's portal logo and accent colour must meet, shared by
 * the API that stores them and the panel that previews them.
 */

/** WCAG AA for normal text. */
export const MIN_TEXT_CONTRAST = 4.5;

/** The portal's text on an accent-coloured button (`--color-primary-fg`). */
export const ACCENT_TEXT_COLOR = '#ffffff';

const SIX_DIGIT_HEX = /^#[0-9a-f]{6}$/i;
// No WHATWG URL here: this package compiles without DOM or Node types.
const HTTPS_URL = /^https:\/\/[a-z0-9.-]+(?::\d{1,5})?(?:[/?#][^\s]*)?$/i;

function relativeLuminance(hex: string): number {
  const [r, g, b] = [1, 3, 5].map((i) => {
    const channel = parseInt(hex.slice(i, i + 2), 16) / 255;
    return channel <= 0.03928 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
  }) as [number, number, number];
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

/**
 * The WCAG contrast ratio of two six-digit hex colours, from 1 to 21.
 *
 * @example
 * contrastRatio('#000000', '#ffffff'); // 21
 * contrastRatio('#0f766e', '#ffffff'); // about 5.47
 */
export function contrastRatio(a: string, b: string): number {
  const [la, lb] = [relativeLuminance(a), relativeLuminance(b)];
  return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
}

export type AccentColorProblem = 'format' | 'contrast';

/**
 * Why an accent colour is refused, or null when it is fine. It must be a
 * six-digit hex, and the portal's button text must stay readable on it.
 *
 * @example
 * accentColorProblem('#0f766e'); // null
 * accentColorProblem('#fde047'); // 'contrast'
 * accentColorProblem('teal'); // 'format'
 */
export function accentColorProblem(value: string): AccentColorProblem | null {
  if (!SIX_DIGIT_HEX.test(value)) return 'format';
  return contrastRatio(value, ACCENT_TEXT_COLOR) >= MIN_TEXT_CONTRAST ? null : 'contrast';
}

export type LogoUrlProblem = 'https' | 'svg';

/**
 * Why a logo URL is refused, or null when it is fine. It must be an absolute
 * https URL, and not an SVG, which can carry script. Every surface renders
 * the logo through an `img`, which runs none; refusing SVG keeps that true
 * for any surface that might inline it.
 *
 * @example
 * logoUrlProblem('https://cdn.example.com/logo.png'); // null
 * logoUrlProblem('http://cdn.example.com/logo.png'); // 'https'
 * logoUrlProblem('https://cdn.example.com/logo.svg'); // 'svg'
 */
export function logoUrlProblem(value: string): LogoUrlProblem | null {
  if (!HTTPS_URL.test(value)) return 'https';
  return /\.svgz?$/i.test(value.replace(/[?#].*$/, '')) ? 'svg' : null;
}
