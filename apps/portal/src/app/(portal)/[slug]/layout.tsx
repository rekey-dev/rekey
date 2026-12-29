import type { ReactNode } from 'react';
import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import { logoUrlProblem } from '@rekey.dev/shared-types';
import { brandScheme, brandTokens, safeHttpUrl, supportLink } from '@/lib/config';
import { getPortalConfigOrRefresh, getPortalUser } from '@/lib/session';
import { signOutAction } from '@/lib/actions';
import { portalNav } from '@/lib/portal-nav';
import { Button } from '@/components/button';
import { NavLink } from '@/components/nav-link';
import { PortalTabs } from '@/components/portal-tabs';
import { licenses } from '@/lib/account-usage';

// Tab title carries the merchant's brand, the only name a customer knows.
// The config lookup is React-cached, so the layout render reuses this fetch.
export async function generateMetadata({
  params,
}: {
  params: Promise<{ slug: string }>;
}): Promise<Metadata> {
  const { slug } = await params;
  const config = await getPortalConfigOrRefresh(slug);
  if (!config) return {};
  const appName = config.branding.displayName || config.name;
  return { title: `${appName} customer portal` };
}

function FooterLink({ href, children }: { href: string; children: ReactNode }): React.JSX.Element {
  return (
    <a
      href={href}
      className="portal-link"
      {...(href.startsWith('http') ? { target: '_blank', rel: 'noopener noreferrer' } : {})}
    >
      {children}
    </a>
  );
}

export default async function SlugLayout({
  children,
  params,
}: {
  children: ReactNode;
  params: Promise<{ slug: string }>;
}): Promise<React.JSX.Element> {
  const { slug } = await params;
  const config = await getPortalConfigOrRefresh(slug);
  if (!config) notFound();
  const session = await getPortalUser(slug);

  const b = config.branding;
  const title = b.displayName || config.name;
  // Stored before the write-time check existed, a logo may still be http or SVG; those are not shown.
  const logoUrl = b.logoUrl && logoUrlProblem(b.logoUrl) === null ? b.logoUrl : undefined;
  const supportHref = supportLink(b);
  const termsHref = safeHttpUrl(b.termsUrl);
  const privacyHref = safeHttpUrl(b.privacyUrl);
  const vars = brandTokens(b);
  const brandStyle = Object.keys(vars).length ? (vars as React.CSSProperties) : undefined;
  const holdsLicences = session ? ((await licenses(config, session.accessToken, 1)) ?? []).length > 0 : false;
  const nav = session ? portalNav(slug, config, { ...session, holdsLicences }) : [];

  const brand = (
    <a href={`/${slug}`} className="flex min-w-0 items-center gap-2.5 rounded-md">
      {logoUrl ? (
        // eslint-disable-next-line @next/next/no-img-element
        <img
          src={logoUrl}
          alt=""
          referrerPolicy="no-referrer"
          className="h-8 w-auto max-w-[160px] flex-none rounded object-contain"
        />
      ) : (
        <span
          aria-hidden
          className="grid size-8 flex-none place-items-center rounded-lg bg-[var(--color-primary)] text-sm font-semibold text-[var(--color-primary-fg)]"
        >
          {title.trim().charAt(0).toUpperCase()}
        </span>
      )}
      {/* A logo usually carries the name already, so on a phone it stands alone. */}
      <span className={logoUrl ? 'sr-only min-w-0 leading-tight sm:not-sr-only' : 'min-w-0 leading-tight'}>
        <span className="block truncate text-[15px] font-semibold text-[var(--color-fg)]">{title}</span>
        {b.tagline && <span className="block truncate text-xs text-[var(--color-muted-fg)]">{b.tagline}</span>}
      </span>
    </a>
  );

  const footer = (supportHref || termsHref || privacyHref) && (
    <footer className="mt-12 flex flex-wrap justify-center gap-x-5 gap-y-2 text-xs text-[var(--color-muted-fg)]">
      {supportHref && (
        <span>
          Need help? <FooterLink href={supportHref}>Contact support</FooterLink>
        </span>
      )}
      {termsHref && <FooterLink href={termsHref}>Terms</FooterLink>}
      {privacyHref && <FooterLink href={privacyHref}>Privacy</FooterLink>}
    </footer>
  );

  return (
    // Full-bleed wrapper so a custom --color-bg paints the whole viewport, not
    // just the centered column. Brand tokens cascade to every child.
    <div
      className="min-h-screen bg-[var(--color-bg)] text-[var(--color-fg)]"
      style={brandStyle}
      data-scheme={brandScheme(b)}
    >
      {session ? (
        <>
          <a
            href="#main"
            className="sr-only focus:not-sr-only focus:fixed focus:left-4 focus:top-4 focus:z-[60] focus:rounded-md focus:bg-[var(--color-primary)] focus:px-4 focus:py-2 focus:text-sm focus:font-medium focus:text-[var(--color-primary-fg)]"
          >
            Skip to main content
          </a>
          <header className="border-b border-[var(--color-border)] bg-[var(--color-surface)]">
            <div className="mx-auto flex h-16 max-w-3xl items-center justify-between gap-3 px-4 sm:px-6">
              {brand}
              <div className="flex min-w-0 items-center gap-2 text-sm text-[var(--color-muted-fg)] sm:gap-3">
                <span className="min-w-0 max-w-[32vw] truncate sm:max-w-[16rem]" title={session.user.email}>
                  {session.user.email}
                </span>
                <form action={signOutAction.bind(null, slug)} className="flex-none">
                  <Button type="submit" variant="secondary" className="px-3">
                    Sign out
                  </Button>
                </form>
              </div>
            </div>
            {nav.length > 0 && (
              <PortalTabs>
                <ul className="flex">
                  {nav.map((item) => (
                    <li key={item.href}>
                      <NavLink href={item.href} exact={item.exact}>
                        {item.label}
                      </NavLink>
                    </li>
                  ))}
                </ul>
              </PortalTabs>
            )}
          </header>
          <div className="mx-auto max-w-3xl px-4 pb-10 pt-6 sm:px-6 sm:pt-8">
            <main id="main" tabIndex={-1} className="outline-none">
              {children}
            </main>
            {footer}
          </div>
        </>
      ) : (
        <div className="mx-auto max-w-3xl px-4 pb-10 pt-10 sm:px-6 sm:pt-16">
          <header className="mb-6 flex justify-center">{brand}</header>
          <main>{children}</main>
          {footer}
        </div>
      )}
    </div>
  );
}
