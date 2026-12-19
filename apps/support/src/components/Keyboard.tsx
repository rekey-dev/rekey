'use client';

import { useEffect, type ReactElement } from 'react';
import Form from 'next/form';
import { usePathname, useSearchParams } from 'next/navigation';
import { SEARCH_MIN } from '@/lib/search';
import { INPUT } from '@/components/BrandCard';
import { Icon, Kbd } from '@/components/ui';

export const SEARCH_INPUT_ID = 'customer-search';

/** True when a key press belongs to a field or a menu, not to the page. */
function typing(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  return target.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName);
}

function rows(): HTMLElement[] {
  return Array.from(document.querySelectorAll<HTMLElement>('[data-nav-row]'));
}

function moveRow(step: 1 | -1): void {
  const all = rows();
  if (all.length === 0) return;
  const at = all.indexOf(document.activeElement as HTMLElement);
  const next = at === -1 ? (step === 1 ? 0 : all.length - 1) : Math.min(all.length - 1, Math.max(0, at + step));
  all[next]!.focus();
}

/**
 * The portal's keys, for an agent who works from the keyboard all day:
 * `/` searches, `j` and `k` (or the arrows, once on a list) move through a
 * list and Enter opens the row, and a control with `data-shortcut="n"` is
 * pressed by `n`. Nothing fires while a field has focus or a dialog is open.
 */
export function Shortcuts(): null {
  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (e.defaultPrevented || e.metaKey || e.ctrlKey || e.altKey || typing(e.target)) return;
      if (document.querySelector('dialog[open]')) return;
      const onRow = document.activeElement instanceof HTMLElement && document.activeElement.hasAttribute('data-nav-row');
      if (e.key === '/') {
        const search = document.getElementById(SEARCH_INPUT_ID);
        if (search instanceof HTMLInputElement) {
          e.preventDefault();
          search.focus();
          search.select();
        }
      } else if (e.key === 'j' || (onRow && e.key === 'ArrowDown')) {
        e.preventDefault();
        moveRow(1);
      } else if (e.key === 'k' || (onRow && e.key === 'ArrowUp')) {
        e.preventDefault();
        moveRow(-1);
      } else if (e.key.length === 1) {
        const target = document.querySelector<HTMLElement>(`[data-shortcut="${CSS.escape(e.key.toLowerCase())}"]`);
        if (target) {
          e.preventDefault();
          target.click();
        }
      }
    };
    // An open account menu closes on a click outside it or on Escape.
    const closeMenus = (e: Event): void => {
      for (const menu of document.querySelectorAll<HTMLDetailsElement>('details[data-menu][open]')) {
        if (e instanceof KeyboardEvent ? e.key === 'Escape' : !menu.contains(e.target as Node)) {
          menu.open = false;
          if (e instanceof KeyboardEvent) menu.querySelector('summary')?.focus();
        }
      }
    };
    document.addEventListener('keydown', onKey);
    document.addEventListener('keydown', closeMenus);
    document.addEventListener('click', closeMenus);
    return () => {
      document.removeEventListener('keydown', onKey);
      document.removeEventListener('keydown', closeMenus);
      document.removeEventListener('click', closeMenus);
    };
  }, []);
  return null;
}

/** The customer search in the portal's header, on every page. */
export function HeaderSearch({ slug }: { slug: string }): ReactElement {
  const pathname = usePathname();
  const params = useSearchParams();
  // Only the search page has a query to show back.
  const q = pathname === `/${slug}` ? (params.get('q') ?? '') : '';
  return (
    // next/form: the search loads in place, without a full page load.
    <Form action={`/${slug}`} role="search" className="relative">
      <span className="pointer-events-none absolute inset-y-0 left-2.5 flex items-center text-[var(--color-faint-fg)]">
        <Icon name="search" size={14} />
      </span>
      <input
        id={SEARCH_INPUT_ID}
        key={q}
        type="search"
        name="q"
        defaultValue={q}
        required
        minLength={SEARCH_MIN}
        maxLength={254}
        aria-label="Search customers"
        placeholder="Email or id"
        className={`${INPUT} min-h-0 py-1.5 pl-8 pr-9`}
      />
      <span className="pointer-events-none absolute inset-y-0 right-2.5 flex items-center">
        <Kbd>/</Kbd>
      </span>
    </Form>
  );
}
