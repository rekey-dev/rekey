'use client';

/**
 * The logo and accent colour fields, with a preview of the portal header and
 * a button drawn the way the portal draws them. The preview says, before
 * saving, whether the portal would accept each value.
 */

import * as React from 'react';
import {
  ACCENT_TEXT_COLOR,
  MIN_TEXT_CONTRAST,
  accentColorProblem,
  contrastRatio,
  logoUrlProblem,
} from '@rekey.dev/shared-types';

const NEUTRAL_ACCENT = '#171717';

const LOGO_PROBLEM = {
  https: 'Use a full https:// link to the image.',
  svg: 'SVG logos are not accepted, because an SVG can carry script. Use PNG, JPEG or WebP.',
} as const;

function accentNote(value: string): { text: string; refused: boolean } {
  if (value === '') return { text: 'Leave empty to keep the neutral default.', refused: false };
  const problem = accentColorProblem(value);
  if (problem === 'format') return { text: 'Enter a six-digit hex colour, such as #0f766e.', refused: true };
  const ratio = contrastRatio(value, ACCENT_TEXT_COLOR).toFixed(1);
  if (problem === 'contrast') {
    return {
      text: `White button text on this colour has ${ratio}:1 contrast; ${MIN_TEXT_CONTRAST}:1 is needed. Choose a darker colour.`,
      refused: true,
    };
  }
  return { text: `White button text on this colour has ${ratio}:1 contrast.`, refused: false };
}

export function BrandLookFields({
  inputClassName,
  title,
  defaultLogoUrl,
  defaultAccent,
}: {
  inputClassName: string;
  title: string;
  defaultLogoUrl: string;
  defaultAccent: string;
}): React.JSX.Element {
  const [logoUrl, setLogoUrl] = React.useState(defaultLogoUrl);
  const [accent, setAccent] = React.useState(defaultAccent);
  const trimmedLogo = logoUrl.trim();
  const trimmedAccent = accent.trim();
  const logoProblem = trimmedLogo === '' ? null : logoUrlProblem(trimmedLogo);
  const note = accentNote(trimmedAccent);
  const shownAccent = trimmedAccent !== '' && !note.refused ? trimmedAccent : NEUTRAL_ACCENT;

  return (
    <>
      <label className="space-y-1">
        <span className="text-xs font-medium">Logo URL</span>
        <input
          name="logoUrl"
          type="url"
          value={logoUrl}
          onChange={(e) => setLogoUrl(e.target.value)}
          placeholder="https://…/logo.png"
          aria-invalid={logoProblem !== null}
          aria-describedby="logo-url-note"
          className={inputClassName}
        />
        <span id="logo-url-note" className={`block text-xs ${logoProblem ? 'text-red-600' : 'text-[var(--color-muted-fg)]'}`}>
          {logoProblem ? LOGO_PROBLEM[logoProblem] : 'PNG, JPEG or WebP over https.'}
        </span>
      </label>
      <label className="space-y-1">
        <span className="text-xs font-medium">Accent colour</span>
        <span className="flex gap-2">
          <input
            type="color"
            aria-label="Pick the accent colour"
            value={accentColorProblem(trimmedAccent) === 'format' ? NEUTRAL_ACCENT : trimmedAccent}
            onChange={(e) => setAccent(e.target.value)}
            className="h-9 w-11 flex-none cursor-pointer rounded-md border border-[var(--color-border)] bg-[var(--color-surface)] p-1"
          />
          <input
            name="primaryColor"
            type="text"
            value={accent}
            onChange={(e) => setAccent(e.target.value)}
            placeholder="#0f766e"
            aria-invalid={note.refused}
            aria-describedby="accent-note"
            className={inputClassName}
          />
        </span>
        <span id="accent-note" className={`block text-xs ${note.refused ? 'text-red-600' : 'text-[var(--color-muted-fg)]'}`}>
          {note.text}
        </span>
      </label>
      <figure className="space-y-1 sm:col-span-2">
        <figcaption className="text-xs font-medium">Preview</figcaption>
        <div
          aria-hidden
          className="flex flex-wrap items-center justify-between gap-3 rounded-md border border-[var(--color-border)] bg-[#fafafa] px-4 py-3 text-[#171717]"
        >
          <span className="flex min-w-0 items-center gap-2.5">
            {trimmedLogo !== '' && logoProblem === null && (
              // eslint-disable-next-line @next/next/no-img-element
              <img src={trimmedLogo} alt="" referrerPolicy="no-referrer" className="h-7 w-auto max-w-[160px] rounded object-contain" />
            )}
            <span className="truncate text-sm font-semibold">{title}</span>
          </span>
          <span
            className="inline-flex min-h-9 items-center rounded-md px-3 text-xs font-medium"
            style={{ backgroundColor: shownAccent, color: ACCENT_TEXT_COLOR }}
          >
            Download
          </span>
        </div>
      </figure>
    </>
  );
}
