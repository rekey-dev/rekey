/**
 * Button class strings. A plain module, not the client SubmitButton file: a
 * server component that imports a string from a 'use client' module gets a
 * client reference, not the string, and its button renders unstyled.
 */

// The operator panel's button styles (apps/panel Button.tsx), as class strings.
const BASE =
  'inline-flex items-center justify-center gap-1.5 whitespace-nowrap rounded-md font-medium transition-colors disabled:cursor-not-allowed disabled:opacity-50';
const OUTLINE = 'border border-[var(--color-border)] hover:bg-[var(--color-surface-muted)]';
const DANGER_TONE =
  'border border-[color-mix(in_srgb,var(--color-danger)_40%,transparent)] text-[var(--color-danger)] hover:bg-[color-mix(in_srgb,var(--color-danger)_10%,transparent)]';

export const PRIMARY_BUTTON = `${BASE} px-3.5 py-2 text-sm bg-[var(--color-primary)] text-[var(--color-primary-fg)] hover:bg-[var(--color-primary-hover)]`;
export const QUIET_BUTTON = `${BASE} ${OUTLINE} px-3 py-1.5 text-sm`;
/** Removes access or moves money. Outlined red, like every destructive control in the panel. */
export const DANGER_BUTTON = `${BASE} ${DANGER_TONE} px-3 py-1.5 text-sm`;
/** The same two, sized for a row in a list. */
export const ROW_BUTTON = `${BASE} ${OUTLINE} px-2 py-1 text-xs`;
export const ROW_DANGER_BUTTON = `${BASE} ${DANGER_TONE} px-2 py-1 text-xs`;
