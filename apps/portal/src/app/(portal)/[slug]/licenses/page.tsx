import * as React from 'react';
import { StatusBadge } from '@/components/status-badge';
import { headers } from 'next/headers';
import { notFound, redirect } from 'next/navigation';
import { getPortalConfig } from '@/lib/config';
import { getPortalUser, portalClientFor } from '@/lib/session';
import { redirectWhileTwoFactorOutstanding } from '@/lib/two-factor';
import { checkoutLocale } from '@/lib/checkout-format';
import { PORTAL_TIME_ZONE, formatDate } from '@/lib/format';
import { licenses } from '@/lib/account-usage';
import { LICENSE_KEY_SHOWN_ONCE_HERE, licenseKindWord } from '@/lib/account-usage-copy';
import { machinesOfLiveLicenses } from '@/lib/license-machines';
import { MACHINE_REMOVED, licenseMachineErrorCopy } from '@/lib/license-machines-copy';
import { Banner } from '@/components/banner';
import { Card } from '@/components/card';
import { LicenseMachines } from '@/components/license-machines';
import { LicenseKeyReplacement } from '@/components/license-key-replacement';
import { replaceLicenseKeyAction, showLicenseKeyAction } from '@/lib/license-actions';

export const dynamic = 'force-dynamic';

const mutedCls = 'text-sm text-[var(--color-muted-fg)]';

async function planNames(slug: string, accessToken: string): Promise<Map<string, string>> {
  const client = await portalClientFor(slug);
  if (!client) return new Map();
  const plans = await client
    .getPlans({ limit: 100 }, { accessToken })
    .then((r) => r.items)
    .catch(() => []);
  return new Map(plans.map((p) => [p.id, p.name]));
}

export default async function LicensesPage({
  params,
  searchParams,
}: {
  params: Promise<{ slug: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}): Promise<React.JSX.Element> {
  const { slug } = await params;
  const sp = await searchParams;
  const session = await getPortalUser(slug);
  if (!session) redirect(`/${slug}/login`);
  await redirectWhileTwoFactorOutstanding(slug, session.accessToken);
  const config = await getPortalConfig(slug);
  if (!config) notFound();

  const appName = config.branding.displayName || config.name;
  const locale = checkoutLocale((await headers()).get('accept-language'));
  const dateOf = (value: string): string => formatDate(value, locale, PORTAL_TIME_ZONE);
  const [items, names] = await Promise.all([
    licenses(config, session.accessToken),
    planNames(slug, session.accessToken),
  ]);
  const { machines, canRemove } = await machinesOfLiveLicenses(config, session.accessToken, items ?? []);
  const removed = sp.done === MACHINE_REMOVED;
  const error = typeof sp.error === 'string' ? sp.error : undefined;

  return (
    <div className="space-y-6">
      <h1 className="portal-title">Your licences</h1>
      {removed && <Banner tone="success">The computer was removed, and its seat is free for another.</Banner>}
      {error && <Banner tone="error">{licenseMachineErrorCopy(error)}</Banner>}
      <Card>
        {items === null ? (
          <p className={mutedCls}>Your licences could not be loaded right now. Reload the page to try again.</p>
        ) : items.length === 0 ? (
          <p className={mutedCls}>
            Licence keys you buy for {appName} appear here.
          </p>
        ) : (
          <div className="space-y-4">
            <ul className="-my-4 divide-y divide-[var(--color-border)]">
              {items.map((license) => {
                const plan = license.planId ? names.get(license.planId) : undefined;
                const details = [
                  license.seatsAllowed !== null
                    ? `For ${license.seatsAllowed} ${license.seatsAllowed === 1 ? 'computer' : 'computers'}`
                    : licenseKindWord(license.kind),
                  license.expiresAt ? `${license.status === 'EXPIRED' ? 'Expired' : 'Expires'} ${dateOf(license.expiresAt)}` : null,
                  license.updatesUntil
                    ? `New versions ${Date.parse(license.updatesUntil) < Date.now() ? 'were included' : 'are included'} until ${dateOf(license.updatesUntil)}`
                    : null,
                  license.subscriptionEnded ? 'Your subscription has ended. Subscribe again and this key works again' : null,
                  `Issued ${dateOf(license.createdAt)}`,
                ].filter(Boolean);
                return (
                  <li key={license.id} className="space-y-2 py-4 text-sm">
                    <div className="flex items-start justify-between gap-3">
                      <div className="min-w-0 space-y-1">
                        {plan && <p className="font-medium text-[var(--color-fg)]">{plan}</p>}
                        <span className="inline-block rounded-md bg-[var(--color-surface-muted)] px-2 py-0.5 font-mono text-xs text-[var(--color-fg)]">
                          {license.keyPrefix}
                          <span aria-hidden>…</span>
                          <span className="sr-only"> (only the start of the key is shown)</span>
                        </span>
                      </div>
                      <span className="flex-none"><StatusBadge status={license.subscriptionEnded ? 'EXPIRED' : license.status} /></span>
                    </div>
                    <p className="text-xs text-[var(--color-muted-fg)]">{details.join(' · ')}</p>
                    <LicenseMachines
                      slug={slug}
                      licenseId={license.id}
                      keyPrefix={license.keyPrefix}
                      appName={appName}
                      seatsAllowed={license.seatsAllowed}
                      machines={machines.get(license.id)}
                      canRemove={canRemove(license)}
                      dateOf={dateOf}
                      returnTo="licenses"
                    />
                    {license.status === 'ACTIVE' && canRemove(license) && (
                      <LicenseKeyReplacement
                        appName={appName}
                        show={showLicenseKeyAction.bind(null, slug, license.id)}
                        replace={replaceLicenseKeyAction.bind(null, slug, license.id)}
                      />
                    )}
                  </li>
                );
              })}
            </ul>
            <p className="border-t border-[var(--color-border)] pt-4 text-xs text-[var(--color-muted-fg)]">{LICENSE_KEY_SHOWN_ONCE_HERE}</p>
          </div>
        )}
      </Card>
    </div>
  );
}
