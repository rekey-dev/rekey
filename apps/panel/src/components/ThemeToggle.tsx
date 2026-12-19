'use client';

/**
 * Light / dark / system theme switcher. Cycles on click; persists the choice in
 * localStorage and applies a `.dark` class to <html> (tailwind darkMode:'class'
 * + the .dark CSS vars in globals.css). "system" follows the OS and live-updates
 * when the OS preference changes. The initial class, and the listener that
 * follows the OS, come from an inline script in the root layout (THEME_INIT),
 * so they work before and without this button being mounted.
 */

import { Icon } from '@/components/Icon';
import * as React from 'react';

export type Theme = 'light' | 'dark' | 'system';
export const THEME_KEY = 'rekey-theme';

/**
 * Inline-script body for the root layout. Runs before paint to avoid FOUC, and
 * keeps "system" following the OS for the life of the page.
 */
export const THEME_INIT = `(function(){try{var q=window.matchMedia('(prefers-color-scheme: dark)');var a=function(){var t=localStorage.getItem('${THEME_KEY}')||'system';document.documentElement.classList.toggle('dark',t==='dark'||(t==='system'&&q.matches));};a();q.addEventListener('change',a);}catch(e){}})();`;

function applyTheme(theme: Theme): void {
  const dark =
    theme === 'dark' ||
    (theme === 'system' && window.matchMedia('(prefers-color-scheme: dark)').matches);
  document.documentElement.classList.toggle('dark', dark);
}

const ICON: Record<Theme, React.JSX.Element> = {
  light: (
    <Icon name="sun" size={14} />
  ),
  dark: (
    <Icon name="moon" size={14} />
  ),
  system: (
    <Icon name="monitor" size={14} />
  ),
};
const LABEL: Record<Theme, string> = { light: 'Light', dark: 'Dark', system: 'System' };
const NEXT: Record<Theme, Theme> = { light: 'dark', dark: 'system', system: 'light' };

function storedTheme(): Theme {
  try {
    const stored = localStorage.getItem(THEME_KEY);
    return stored === 'light' || stored === 'dark' ? stored : 'system';
  } catch {
    return 'system';
  }
}

/** Client-only: it lives in the account menu, which never server-renders open. */
export function ThemeToggle(): React.JSX.Element {
  const [theme, setTheme] = React.useState<Theme>(storedTheme);

  function cycle(): void {
    const next = NEXT[theme];
    setTheme(next);
    try {
      localStorage.setItem(THEME_KEY, next);
    } catch {
      /* ignore */
    }
    applyTheme(next);
  }

  const label = LABEL[theme];

  return (
    <button
      type="button"
      onClick={cycle}
      title={`Theme: ${label} (click to change)`}
      aria-label={`Switch theme, currently ${label}`}
      className="inline-flex items-center gap-2 rounded-md border border-[var(--color-border)] px-2.5 py-1.5 text-xs font-medium text-[var(--color-fg)] hover:bg-[var(--color-surface-muted)]"
    >
      {ICON[theme]}
      {label}
    </button>
  );
}
