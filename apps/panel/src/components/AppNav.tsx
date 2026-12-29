'use client';

/**
 * Two-level product nav: the eight items from `lib/app-sections.ts` (shared
 * with the command palette), then the sections of the active item.
 * `resolveAppNav` decides what is active and what is offered.
 *
 * Clicking an item jumps to its first offered section, the active item
 * included, so it is the way back from a page deep inside it (one customer,
 * one payment). Items with a single section render no second row.
 *
 * An item marked `sideNav` (Settings) lists its sections down the side of the
 * page on wide screens, drawn by `AppSectionFrame`; below `lg` it gets the
 * same tab row as every other item.
 *
 * `main` is `overflow-x: hidden`, so a row wider than the viewport is not
 * merely clipped: its trailing entries become unreachable on a phone. The item
 * row wraps, so all eight stay in view; the tab row scrolls under an edge fade.
 */

import * as React from 'react';
import Link from '@/components/Link';
import { LinkPending } from '@/components/LinkPending';
import { usePathname } from 'next/navigation';
import { Icon, type IconName } from '@/components/Icon';
import { resolveAppNav, type ResolvedAppNav } from '@/lib/app-sections';

const GROUP_ICON: Record<string, IconName> = {
  home: 'house',
  customers: 'users',
  products: 'tag',
  licences: 'key',
  payments: 'credit-card',
  emails: 'mail',
  developers: 'code',
  settings: 'settings',
};

export interface AppNavAccess {
  id: string;
  billingEnabled: boolean;
  /** The caller's effective scopes on this Application; null = unrestricted. */
  scopes?: string[] | null;
  /** How the caller reaches the Application (`access.level`), e.g. 'workspace-admin'. */
  level?: string | null;
}

function useAppNav({ id, billingEnabled, scopes = null, level = null }: AppNavAccess): {
  nav: ResolvedAppNav;
  currentPath: string;
  hrefFor: (seg: string) => string;
} {
  const pathname = usePathname() ?? '';
  const base = `/applications/${id}`;
  const currentPath = (pathname.startsWith(base) ? pathname.slice(base.length) : '').replace(/^\//, '');
  return {
    nav: resolveAppNav(currentPath, { billingEnabled, access: { level, scopes } }),
    currentPath,
    hrefFor: (seg) => (seg === '' ? base : `${base}/${seg}`),
  };
}

export function AppNav(props: AppNavAccess): React.JSX.Element {
  const { nav, currentPath, hrefFor } = useAppNav(props);
  const { items, tabs, activeSeg } = nav;
  const hasSubRow = tabs.length > 1;
  const sideNav = hasSubRow && nav.activeGroup.sideNav === true;

  // The tab row scrolls horizontally on narrow screens, make sure the active
  // tab is visible on mount / navigation. No smooth scrolling on first paint
  // (it would animate on every page load). `inline: 'nearest'` scrolls the
  // nearest scroll container only, so the query stays inside the row.
  const subRowRef = React.useRef<HTMLElement | null>(null);
  const topRowRef = React.useRef<HTMLElement | null>(null);
  React.useEffect(() => {
    for (const row of [topRowRef.current, subRowRef.current]) {
      row?.querySelector<HTMLElement>('[aria-current="page"]')?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    }
  }, [currentPath]);

  return (
    <div className="-mx-6">
      <nav
        ref={topRowRef}
        aria-label="Product"
        className={`flex flex-nowrap items-center gap-1 overflow-x-auto px-6 sm:flex-wrap sm:overflow-visible ${
          !hasSubRow
            ? 'border-b border-[var(--color-border)] pb-2'
            : sideNav
              ? 'lg:border-b lg:border-[var(--color-border)] lg:pb-2'
              : ''
        }`}
      >
        {items.map((g) => (
          <Link
            key={g.key}
            href={hrefFor(g.seg)}
            aria-current={g.active ? 'page' : undefined}
            className={`shrink-0 whitespace-nowrap rounded-md px-3 py-1.5 text-sm font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--color-primary)] ${
              g.active
                ? 'bg-[var(--color-surface-muted)] text-[var(--color-fg)]'
                : 'text-[var(--color-muted-fg)] hover:text-[var(--color-fg)] hover:bg-[color-mix(in_srgb,var(--color-surface-muted)_60%,transparent)]'
            }`}
          >
            <span className="inline-flex items-center gap-1.5">
              {GROUP_ICON[g.key] && (
                <Icon
                  name={GROUP_ICON[g.key]!}
                  className={g.active ? 'text-[var(--color-primary)]' : 'text-[var(--color-faint-fg)]'}
                />
              )}
              <LinkPending>
                {g.off ? (
                  <span className="inline-flex items-center gap-1.5">
                    {g.label}
                    <span className="rounded bg-[var(--color-surface-muted)] px-1 py-px text-[10px] font-medium uppercase tracking-wide text-[var(--color-muted-fg)]">
                      off
                    </span>
                  </span>
                ) : (
                  g.label
                )}
              </LinkPending>
            </span>
          </Link>
        ))}
      </nav>

      {/* Secondary sub-tab row, only for groups with more than one sub-tab. */}
      {hasSubRow && (
        <div className={sideNav ? 'relative lg:hidden' : 'relative'}>
          <nav
            ref={subRowRef}
            aria-label={`${nav.activeGroup.label} sections`}
            className="flex items-center gap-1 border-b border-[var(--color-border)] overflow-x-auto px-6"
          >
            {tabs.map((c, i) => {
              const isActive = c.seg === activeSeg;
              return (
                <React.Fragment key={c.seg || 'index'}>
                  {(c.divideBefore || c.heading) && i > 0 && (
                    <span
                      role="separator"
                      aria-orientation="vertical"
                      className="mx-2 h-5 w-px shrink-0 bg-[var(--color-border)]"
                    />
                  )}
                  <Link
                    href={hrefFor(c.seg)}
                    aria-current={isActive ? 'page' : undefined}
                    className={`-mb-px shrink-0 whitespace-nowrap rounded-t border-b-2 px-3 py-2 text-sm transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[var(--color-primary)] ${
                      isActive
                        ? 'border-[var(--color-primary)] text-[var(--color-fg)] font-medium'
                        : 'border-transparent text-[var(--color-muted-fg)] hover:text-[var(--color-fg)]'
                    }`}
                  >
                    <LinkPending>{c.label}</LinkPending>
                  </Link>
                </React.Fragment>
              );
            })}
          </nav>
          <div
            aria-hidden="true"
            className="pointer-events-none absolute top-0 right-0 h-full w-12 bg-gradient-to-l from-[var(--color-bg)] via-[color-mix(in_srgb,var(--color-bg)_80%,transparent)] to-transparent"
          />
        </div>
      )}
    </div>
  );
}

/**
 * Wraps a product page. Inside an item marked `sideNav`, wide screens get that
 * item's sections listed beside the page under their headings; everywhere
 * else the page renders alone.
 */
export function AppSectionFrame({ children, ...access }: AppNavAccess & { children: React.ReactNode }): React.JSX.Element {
  const { nav, hrefFor } = useAppNav(access);
  if (!nav.activeGroup.sideNav || nav.tabs.length < 2) return <div>{children}</div>;
  return (
    <div className="lg:grid lg:grid-cols-[11.5rem_minmax(0,1fr)] lg:gap-8">
      <nav aria-label={`${nav.activeGroup.label} sections`} className="sticky top-6 hidden self-start lg:block">
        <ul className="space-y-0.5">
          {nav.tabs.map((c) => {
            const isActive = c.seg === nav.activeSeg;
            return (
              <li key={c.seg}>
                {c.heading && (
                  <p className="px-2.5 pb-1.5 pt-5 text-[11px] font-medium text-[var(--color-muted-fg)]">{c.heading}</p>
                )}
                <Link
                  href={hrefFor(c.seg)}
                  aria-current={isActive ? 'page' : undefined}
                  className={`flex h-8 items-center rounded-lg px-2.5 text-[13px] transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[color-mix(in_srgb,var(--color-primary)_50%,transparent)] ${
                    isActive
                      ? 'bg-[var(--color-surface-muted)] font-medium text-[var(--color-fg)]'
                      : 'text-[var(--color-muted-fg)] hover:bg-[color-mix(in_srgb,var(--color-surface-muted)_60%,transparent)] hover:text-[var(--color-fg)]'
                  }`}
                >
                  <LinkPending>{c.label}</LinkPending>
                </Link>
              </li>
            );
          })}
        </ul>
      </nav>
      <div className="min-w-0">{children}</div>
    </div>
  );
}
