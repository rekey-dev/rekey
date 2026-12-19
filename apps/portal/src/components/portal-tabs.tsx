'use client';

import * as React from 'react';
import type { ReactNode } from 'react';

/**
 * The section tabs' scroll strip. The edge fade says more tabs sit off screen,
 * so it is dropped once the strip reaches its end (or never overflowed), where
 * it would otherwise clip the last tab and its focus outline.
 */
export function PortalTabs({ children }: { children: ReactNode }): ReactNode {
  const ref = React.useRef<HTMLElement>(null);
  const [atEnd, setAtEnd] = React.useState(false);
  React.useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const update = (): void => setAtEnd(el.scrollLeft + el.clientWidth >= el.scrollWidth - 1);
    update();
    el.addEventListener('scroll', update, { passive: true });
    window.addEventListener('resize', update);
    return () => {
      el.removeEventListener('scroll', update);
      window.removeEventListener('resize', update);
    };
  }, []);
  return (
    <nav
      ref={ref}
      aria-label="Account sections"
      data-at-end={atEnd || undefined}
      className="portal-tabs mx-auto max-w-3xl overflow-x-auto px-2 sm:px-4"
    >
      {children}
    </nav>
  );
}
