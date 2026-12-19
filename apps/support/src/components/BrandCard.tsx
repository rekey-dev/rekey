import type { CSSProperties, ReactElement, ReactNode } from 'react';
import { accentStyle, safeLogoUrl } from '@/lib/branding';

/**
 * The Application's logo, or its initial on a tile of its colour when it has
 * no https logo. Decorative: its name is always beside it.
 */
export function BrandLogo({ logoUrl, name, size }: { logoUrl: string | null; name: string; size: number }): ReactElement {
  const src = safeLogoUrl(logoUrl);
  if (src === null) {
    return (
      <span
        aria-hidden
        style={{ width: size, height: size }}
        className="grid shrink-0 place-items-center rounded-md bg-[var(--color-primary-soft)] text-sm font-bold text-[var(--color-link)]"
      >
        {name.trim().charAt(0).toUpperCase() || '?'}
      </span>
    );
  }
  return (
    // A plain <img>: the logo is on a host the operator chose, which the image
    // optimiser would have to be configured to fetch from.
    // eslint-disable-next-line @next/next/no-img-element
    <img src={src} alt="" width={size} height={size} className="shrink-0 rounded-md object-contain" referrerPolicy="no-referrer" />
  );
}

/** The centred card every signed-out and refused page uses. */
export function CenteredCard({
  title,
  brand,
  style,
  children,
}: {
  title: string;
  /** Shown above the title: the product the page belongs to. */
  brand?: ReactNode;
  style?: CSSProperties;
  children: ReactNode;
}): ReactElement {
  return (
    <main data-accent style={style} className="auth-backdrop grid min-h-screen place-items-center px-4 py-10 sm:px-6">
      <div className="panel-card relative w-full max-w-md rounded-xl border border-[var(--color-border)] bg-[var(--color-surface)] p-6 shadow-sm sm:p-8">
        <svg className="auth-trace" aria-hidden="true" focusable="false">
          <rect pathLength={1} />
        </svg>
        <div className="space-y-5">
          <div className="space-y-3">
            {brand}
            <h1 className="text-2xl font-semibold tracking-tight">{title}</h1>
          </div>
          {children}
        </div>
      </div>
    </main>
  );
}

/** The card the signed-out pages share, in the Application's colour, under its name and logo. */
export function BrandCard({
  look,
  title,
  children,
}: {
  look: { name: string; logoUrl: string | null; primaryColor: string | null };
  title: string;
  children: ReactNode;
}): ReactElement {
  return (
    <CenteredCard
      title={title}
      style={accentStyle(look.primaryColor) as CSSProperties}
      brand={
        <div className="flex items-center gap-2.5">
          <BrandLogo logoUrl={look.logoUrl} name={look.name} size={28} />
          <span className="text-sm font-medium text-[var(--color-muted-fg)]">{look.name}</span>
        </div>
      }
    >
      {children}
    </CenteredCard>
  );
}

export const INPUT =
  'min-h-[2.375rem] w-full rounded-md border border-[var(--color-border)] bg-[var(--color-surface)] px-3 py-2 text-base placeholder:text-[var(--color-faint-fg)] focus:border-[var(--color-link)] focus:outline-none focus:ring-2 focus:ring-[color-mix(in_srgb,var(--color-link)_30%,transparent)] sm:text-sm';

/** A form field with its label above. */
export function Field({ label, children }: { label: string; children: ReactNode }): ReactElement {
  return (
    <label className="block space-y-1.5">
      <span className="text-xs font-medium">{label}</span>
      {children}
    </label>
  );
}
