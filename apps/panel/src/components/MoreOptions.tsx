'use client';

import * as React from 'react';
import { Icon } from '@/components/Icon';
import { MORE_OPTIONS_COOKIE, writeOpenForms } from '@/lib/more-options';

interface Memory {
  isOpen: (form: string) => boolean;
  remember: (form: string, open: boolean) => void;
}

const MemoryContext = React.createContext<Memory | null>(null);

/**
 * Remembers, per browser, which forms had their "More options" block left
 * open. The authed layout reads the cookie and passes `open`, so the first
 * render already matches.
 */
export function MoreOptionsMemory({ open, children }: { open: string[]; children: React.ReactNode }): React.JSX.Element {
  const [forms, setForms] = React.useState(() => new Set(open));
  const memory = React.useMemo<Memory>(
    () => ({
      isOpen: (form) => forms.has(form),
      remember: (form, isOpen) => {
        const next = new Set(forms);
        if (isOpen) next.add(form);
        else next.delete(form);
        setForms(next);
        const value = writeOpenForms(next);
        document.cookie = `${MORE_OPTIONS_COOKIE}=${value}; path=/; max-age=${value ? 60 * 60 * 24 * 365 : 0}; samesite=lax`;
      },
    }),
    [forms],
  );
  return <MemoryContext.Provider value={memory}>{children}</MemoryContext.Provider>;
}

/**
 * The fields a form does not need for the common case, folded into one native
 * `<details>`. It opens itself when `mustOpen` (a field inside holds a value
 * other than its default, or has an error) and when the browser finds an
 * invalid field inside on submit. Nothing required belongs in it.
 *
 * @example
 * <MoreOptions form="coupon-create" summary="Limits, dates, currencies" mustOpen={Boolean(initial.endsAt)}>
 *   <Field label="Expires at">…</Field>
 * </MoreOptions>
 */
export function MoreOptions({
  form,
  summary,
  mustOpen = false,
  children,
}: {
  form: string;
  summary?: string;
  mustOpen?: boolean;
  children: React.ReactNode;
}): React.JSX.Element {
  const memory = React.useContext(MemoryContext);
  const [open, setOpen] = React.useState(() => mustOpen || (memory?.isOpen(form) ?? false));
  const ref = React.useRef<HTMLDetailsElement>(null);

  React.useEffect(() => {
    if (mustOpen) setOpen(true);
  }, [mustOpen]);

  React.useEffect(() => {
    const details = ref.current;
    if (!details) return;
    // Opened before the event returns: the browser then focuses the field and
    // shows its message. A state update lands too late and the save does nothing.
    const reveal = (): void => {
      details.open = true;
      setOpen(true);
    };
    details.addEventListener('invalid', reveal, true);
    return () => details.removeEventListener('invalid', reveal, true);
  }, []);

  return (
    <details
      ref={ref}
      open={open}
      onToggle={(e) => {
        const now = e.currentTarget.open;
        if (now === open) return;
        setOpen(now);
        memory?.remember(form, now);
      }}
      className="group rounded-md border border-[var(--color-border)]"
    >
      <summary className="flex cursor-pointer list-none items-center justify-between gap-3 rounded-md px-3 py-2.5 text-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--color-primary)]">
        <span className="font-medium">More options</span>
        <span className="flex items-center gap-2 text-xs text-[var(--color-muted-fg)]">
          {summary && <span className="hidden sm:inline">{summary}</span>}
          <Icon name="chevron-down" size={14} className="-rotate-90 transition-transform group-open:rotate-0" />
        </span>
      </summary>
      <div className="space-y-3 border-t border-[var(--color-border)] px-3 py-3">{children}</div>
    </details>
  );
}
