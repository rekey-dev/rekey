import { Suspense, type CSSProperties, type ReactElement, type ReactNode } from 'react';
import Link from 'next/link';
import { apiGet, unlessBusy } from '@/lib/api';
import { accentStyle } from '@/lib/branding';
import { loadPortal } from '@/lib/portal';
import { refusalCopy } from '@/lib/refusal-copy';
import { panelSecurityUrl } from '@/lib/panel-url';
import { BrandLogo, CenteredCard } from '@/components/BrandCard';
import { HeaderSearch, Shortcuts } from '@/components/Keyboard';
import { PRIMARY_BUTTON, QUIET_BUTTON } from '@/components/button-styles';
import { Icon } from '@/components/ui';

interface Me {
  user: { email: string };
}

/** How the signed-in operator stands on this portal, in the panel's words. */
const LEVEL_LABEL: Readonly<Record<string, string>> = {
  APP_SUPPORT: 'Support',
  APP_SUPPORT_SENIOR: 'Senior support',
  APP_ADMIN: 'Full access',
  'workspace-admin': 'Workspace admin',
};

const MENU_ITEM =
  'flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-sm text-[var(--color-fg)] hover:bg-[var(--color-surface-muted)]';

function signOutAction(slug: string): string {
  return `/sign-out?slug=${encodeURIComponent(slug)}`;
}

function AccountMenu({
  slug,
  email,
  level,
  securityUrl,
}: {
  slug: string;
  email: string | null;
  level: string;
  securityUrl: string | null;
}): ReactElement {
  return (
    <details data-menu className="relative">
      <summary
        aria-label="Account"
        className="flex cursor-pointer list-none items-center gap-2 rounded-md px-2 py-1.5 text-sm text-[var(--color-muted-fg)] hover:bg-[var(--color-surface-muted)] hover:text-[var(--color-fg)] [&::-webkit-details-marker]:hidden"
      >
        <Icon name="user-round" />
        <span className="hidden md:inline">{level}</span>
        <Icon name="chevron-down" size={14} />
      </summary>
      <div className="panel-card absolute right-0 z-30 mt-1 w-64 rounded-lg border border-[var(--color-border)] bg-[var(--color-surface)] p-1 shadow-lg">
        <div className="border-b border-[var(--color-border)] px-2 pb-2 pt-1.5">
          {email && <p className="truncate text-sm font-medium">{email}</p>}
          <p className="text-xs text-[var(--color-muted-fg)]">{level}</p>
        </div>
        <div className="pt-1">
          {/* Two-factor, passkeys, password and sessions are pages of the
              operator panel. Shown only when this deployment knows where
              that is. */}
          {securityUrl && (
            <a href={securityUrl} className={MENU_ITEM}>
              <Icon name="shield" className="text-[var(--color-faint-fg)]" />
              Account and security
            </a>
          )}
          <form method="post" action={signOutAction(slug)}>
            <button type="submit" className={MENU_ITEM}>
              <Icon name="log-out" className="text-[var(--color-faint-fg)]" />
              Sign out
            </button>
          </form>
        </div>
      </div>
    </details>
  );
}

export default async function AuthedLayout({
  children,
  params,
}: {
  children: ReactNode;
  params: Promise<{ slug: string }>;
}): Promise<ReactElement> {
  const { slug } = await params;
  const access = await loadPortal(slug);
  // Decoration: a failed read drops the email from the header, nothing more.
  const me = await apiGet<Me>('/api/v1/tenant/auth/me').catch(unlessBusy(() => null));
  const email = me?.user.email ?? null;

  const securityUrl = panelSecurityUrl();

  if (access.kind === 'refused') {
    const copy = refusalCopy(access.refusal, access.portalName);

    // In Rekey's own colour: a member refused here is told nothing about the
    // product, its look included.
    return (
      <CenteredCard title={copy.title}>
        <p className="text-sm text-[var(--color-muted-fg)]">{copy.body}</p>
        {access.refusal === 'SUPPORT_MFA_REQUIRED' &&
          (securityUrl ? (
            <p className="text-sm">
              <a href={securityUrl} className="font-medium text-[var(--color-link)] underline">
                Open your account&apos;s security page
              </a>{' '}
              in the Rekey panel. Sign in there with this same account if it asks.
            </p>
          ) : (
            <p className="text-sm text-[var(--color-muted-fg)]">
              Do it in this workspace&apos;s Rekey panel, under Account, then Security. A workspace owner or admin can
              give you the panel&apos;s address.
            </p>
          ))}
        {email && <p className="text-sm text-[var(--color-muted-fg)]">Signed in as {email}</p>}
        <div className="flex flex-wrap items-center gap-2">
          {/* Asks the API again: after two-factor is set up, a level is
              given or the portal is switched on, this is the way in. */}
          <a href={`/${slug}`} className={PRIMARY_BUTTON}>
            Try again
          </a>
          <form method="post" action={signOutAction(slug)}>
            <button type="submit" className={QUIET_BUTTON}>
              Sign out
            </button>
          </form>
        </div>
      </CenteredCard>
    );
  }

  const { application, viewer } = access.portal;
  return (
    <div data-accent style={accentStyle(application.primaryColor) as CSSProperties} className="min-h-screen">
      <a
        href="#main"
        className="sr-only rounded-md bg-[var(--color-surface)] px-3 py-2 text-sm focus:not-sr-only focus:fixed focus:left-3 focus:top-3 focus:z-50"
      >
        Skip to content
      </a>
      <header className="sticky top-0 z-20 border-b border-[var(--color-border)] bg-[color-mix(in_srgb,var(--color-surface)_88%,transparent)] backdrop-blur">
        <div className="mx-auto flex max-w-7xl flex-wrap items-center gap-x-4 gap-y-2 px-4 py-2 sm:px-6">
          <Link href={`/${slug}`} className="flex min-w-0 items-center gap-2.5 rounded-md">
            <BrandLogo logoUrl={application.logoUrl} name={application.name} size={28} />
            <span className="truncate text-sm font-semibold">{application.name}</span>
          </Link>
          <div className="order-last w-full sm:order-none sm:ml-4 sm:w-auto sm:max-w-sm sm:flex-1">
            {/* useSearchParams in a layout needs its own boundary. */}
            <Suspense fallback={null}>
              <HeaderSearch slug={slug} />
            </Suspense>
          </div>
          <div className="ml-auto">
            <AccountMenu slug={slug} email={email} level={LEVEL_LABEL[viewer.level] ?? 'View only'} securityUrl={securityUrl} />
          </div>
        </div>
      </header>
      <main id="main" className="mx-auto max-w-7xl space-y-5 px-4 py-6 sm:px-6">
        {children}
      </main>
      <Shortcuts />
    </div>
  );
}
