import * as React from 'react';
import Link from '@/components/Link';
import { getApplication, isSupportOnlyRefusal, type ApplicationRow } from '@/lib/api';
import { supportPortalBase } from '@/lib/support-portal';
import { AppNav, AppSectionFrame } from '@/components/AppNav';
import { Breadcrumb } from '@/components/Breadcrumb';
import { CopyButton } from '@/components/CopyButton';
import { EnvironmentBadge } from '@/components/EnvironmentBadge';
import { Banner } from '@/components/Banner';

export default async function ApplicationDetailLayout({
  children,
  params,
}: {
  children: React.ReactNode;
  params: Promise<{ id: string }>;
}): Promise<React.JSX.Element> {
  const { id } = await params;
  let app: ApplicationRow;
  try {
    app = await getApplication(id);
  } catch (err) {
    if (!isSupportOnlyRefusal(err)) throw err;
    // A support-level grant: the operator pages would all refuse, so say
    // where this person's access is instead of rendering them.
    const base = supportPortalBase();
    return (
      <section className="mx-auto max-w-7xl space-y-5 px-6 py-8 lg:px-8">
        <Breadcrumb items={[{ label: 'Products', href: '/applications' }, { label: 'Support access' }]} />
        <Banner tone="info">
          <strong>Your access to this product is through the support portal.</strong>{' '}
          {base ? (
            <>
              Open it at{' '}
              <a href={base} className="underline underline-offset-2">
                {base}
              </a>{' '}
              and pick this product, or use the link your workspace admin gave you.
            </>
          ) : (
            'Ask a workspace owner or admin for its address.'
          )}{' '}
          {err instanceof Error ? err.message : ''}
        </Banner>
      </section>
    );
  }

  return (
    <section className="mx-auto max-w-7xl space-y-5 px-6 py-8 lg:px-8">
      {/* This header used to run the name, the environment badge, the slug and a
          36-character public key along ONE baseline-aligned row. The key is by
          a wide margin the longest string on that line, so it took the eye
          first and the application's own name, the thing that tells you which
          application you are about to change, read as a prefix to it.

          Two clusters instead: identity left, the identifiers you copy right.
          Nothing is hidden and nothing is newly truncated; they have simply
          stopped competing for the same slot. */}
      <header className="space-y-2">
        <Breadcrumb
          items={[{ label: 'Products', href: '/applications' }, { label: app.name }]}
        />
        <div className="flex flex-wrap items-center justify-between gap-x-6 gap-y-2">
          <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1">
            <h1 className="text-xl font-semibold tracking-tight text-[var(--color-fg)]">
              {app.name}
            </h1>
            {/* In the identity row rather than on a settings tab: it is what the
                application IS. It is now promotable (once, one-way) from the
                Settings tab, but it is still not a field you edit in place. */}
            <EnvironmentBadge environment={app.environment} />
          </div>
          <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
            <span className="font-mono text-xs text-[var(--color-muted-fg)]">{app.slug}</span>
            <span aria-hidden="true" className="hidden text-[var(--color-faint-fg)] sm:inline">
              ·
            </span>
            {/* --color-muted-fg, not --color-faint-fg: this is a value the
                operator is meant to read off the screen and copy, and faint put
                it at 3.72:1 (rgb(107,107,107) on #0a0a0a) at 12px, below AA for
                a string where one wrong character is a silent auth failure.
                Muted measures 7.85:1 on the same background.

                Still not ellipsised, for the same reason. Moving it off the
                title's line is what buys it room; shortening it would trade one
                legibility problem for another. On a phone it is left to the Copy
                button: at 375px it wrapped over three lines above the nav. */}
            <span className="hidden font-mono text-xs text-[var(--color-muted-fg)] sm:inline">{app.publicKey}</span>
            <CopyButton value={app.publicKey} label="Copy publishable key" />
          </div>
        </div>
      </header>

      <AppNav
        id={id}
        billingEnabled={app.billingConfig.enabled}
        scopes={app.access.scopes}
        level={app.access.level}
      />

      {/* In the LAYOUT, not on one page. A disabled application looks entirely
          normal on every tab, the plans are there, the end-users are there,
          the keys are there, and an operator debugging "why is sign-in
          failing" would otherwise have to guess to visit Settings. It renders
          above the tab content on all of them. */}
      {app.disabledAt != null && (
        <Banner tone="warning">
          <strong>This product is off</strong> and refuses every request from its customers.
          Its data and settings are unchanged.{' '}
          <Link href={`/applications/${id}/settings`} className="underline underline-offset-2">
            Turn it on
          </Link>{' '}
          to accept requests again.
        </Banner>
      )}

      <AppSectionFrame
        id={id}
        billingEnabled={app.billingConfig.enabled}
        scopes={app.access.scopes}
        level={app.access.level}
      >
        {children}
      </AppSectionFrame>
    </section>
  );
}
