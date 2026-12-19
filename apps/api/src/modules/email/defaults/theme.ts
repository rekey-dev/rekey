/**
 * The colours and type of the default emails, derived from a brand.
 *
 * The operator picks one colour. Everything that has to stay readable (the
 * button label, links on white, links on the dark card) is chosen against it
 * by contrast, so a very light or very dark brand colour never produces grey
 * text on grey.
 */

import { contrast, type EmailBrand } from './brand.js';

export const FONT_STACK =
  "-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif,'Apple Color Emoji','Segoe UI Emoji'";
export const MONO_STACK = "ui-monospace,SFMono-Regular,Menlo,Consolas,monospace";
export const CONTENT_WIDTH = 600;

// The panel's graphite neutrals (apps/panel globals.css), as solid hex: some
// clients drop rgba colours, and the dark hairline is the panel's 9% white
// flattened onto the card.
const LIGHT = {
  canvas: '#f6f6f8',
  card: '#ffffff',
  border: '#e2e2e8',
  text: '#16161b',
  body: '#3d3d47',
  muted: '#62626e',
  panel: '#f6f6f8',
} as const;

const DARK = {
  canvas: '#08080a',
  card: '#0f0f13',
  border: '#26262b',
  text: '#f4f4f6',
  body: '#d2d2da',
  muted: '#a6a6b2',
  panel: '#17171d',
} as const;

const WHITE = '#ffffff';
const INK = LIGHT.text;
const AA_TEXT = 4.5;
const AA_UI = 3;

export interface Theme {
  light: typeof LIGHT;
  dark: typeof DARK;
  accent: string;
  accentText: string;
  link: string;
  darkLink: string;
  darkButton: string;
  darkButtonText: string;
}

/**
 * @example
 * themeFor(SYSTEM_BRAND).accentText; // '#ffffff'
 */
export function themeFor(brand: EmailBrand): Theme {
  const accent = brand.accent;
  const accentText = contrast(accent, WHITE) >= contrast(accent, INK) ? WHITE : INK;
  const readableOnDark = contrast(accent, DARK.card) >= AA_UI;
  return {
    light: LIGHT,
    dark: DARK,
    accent,
    accentText,
    link: contrast(accent, LIGHT.card) >= AA_TEXT ? accent : LIGHT.text,
    darkLink: contrast(accent, DARK.card) >= AA_TEXT ? accent : DARK.text,
    darkButton: readableOnDark ? accent : DARK.text,
    darkButtonText: readableOnDark ? accentText : INK,
  };
}
