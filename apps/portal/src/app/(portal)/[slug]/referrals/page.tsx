import * as React from 'react';
import { headers } from 'next/headers';
import { notFound, redirect } from 'next/navigation';
import { getPortalConfig } from '@/lib/config';
import { getPortalUser } from '@/lib/session';
import { redirectWhileTwoFactorOutstanding } from '@/lib/two-factor';
import { redirectWhileProfileOutstanding } from '@/lib/profile-completion';
import { checkoutLocale } from '@/lib/checkout-format';
import { PORTAL_TIME_ZONE, formatDate, formatMoney } from '@/lib/format';
import { joinErrorCopy, partnerAccounts, programKeyOf, type PartnerAccount } from '@/lib/referrals';
import { joinProgramAction } from '@/lib/referral-actions';
import { Banner } from '@/components/banner';
import { Card } from '@/components/card';
import { SubmitButton } from '@/components/submit-button';

export const dynamic = 'force-dynamic';

const mutedCls = 'text-sm text-[var(--color-muted-fg)]';

const STATUS_LINE: Record<PartnerAccount['partner']['status'], string | null> = {
  APPROVED: null,
  PENDING: 'Waiting for approval. Your code starts working once you are approved.',
  SUSPENDED: 'Suspended. Your code does not credit new buyers right now.',
};

export default async function ReferralsPage({
  params,
  searchParams,
}: {
  params: Promise<{ slug: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}): Promise<React.JSX.Element> {
  const { slug } = await params;
  const sp = await searchParams;
  const session = await getPortalUser(slug);
  if (!session) redirect(`/${slug}/login?return=referrals`);
  await redirectWhileTwoFactorOutstanding(slug, session.accessToken);
  await redirectWhileProfileOutstanding(slug, session.user, 'referrals');
  const config = await getPortalConfig(slug);
  if (!config?.referrals) notFound();

  const appName = config.branding.displayName || config.name;
  const locale = checkoutLocale((await headers()).get('accept-language'));
  const error = typeof sp.error === 'string' ? sp.error : undefined;
  const joinKey = programKeyOf(sp.join);
  const accounts = await partnerAccounts(config, session.accessToken);
  const alreadyIn = joinKey !== null && accounts?.some((a) => a.partner.programKey === joinKey) === true;

  return (
    <div className="space-y-6">
      <h1 className="portal-title">Referrals</h1>
      {sp.joined === '1' && <Banner tone="success">You are in. Share your code below.</Banner>}
      {error && <Banner tone="error">{joinErrorCopy(error, appName)}</Banner>}

      {joinKey !== null && !alreadyIn && (
        <Card>
          <form action={joinProgramAction.bind(null, slug, joinKey)} className="flex items-center justify-between gap-3">
            <p className="text-sm text-[var(--color-fg)]">
              Join {appName}&apos;s referral program and earn commission when people you refer pay.
            </p>
            <SubmitButton pendingLabel="Joining…">Join</SubmitButton>
          </form>
        </Card>
      )}

      {accounts === null ? (
        <Card>
          <p className={mutedCls}>Your referrals could not be loaded right now. Reload the page to try again.</p>
        </Card>
      ) : accounts.length === 0 ? (
        joinKey === null && (
          <Card>
            <p className={mutedCls}>You are not a partner in any of {appName}&apos;s referral programs. {appName} can send you a link to join one.</p>
          </Card>
        )
      ) : (
        accounts.map((account) => {
          const codes = account.partner.codes.filter((c) => c.disabledAt === null);
          const status = STATUS_LINE[account.partner.status];
          return (
            <Card key={account.partner.id}>
              <div className="space-y-4">
                <div>
                  <h2 className="text-base font-semibold text-[var(--color-fg)]">{account.programName}</h2>
                  {status && <p className={mutedCls}>{status}</p>}
                </div>
                <div>
                  <p className="text-sm text-[var(--color-fg)]">Your {codes.length === 1 ? 'code' : 'codes'}</p>
                  <p className="font-mono text-base text-[var(--color-fg)]">{codes.map((c) => c.code).join(', ')}</p>
                  <p className={mutedCls}>
                    Share a link to {appName} with <span className="font-mono">?ref={codes[0]?.code ?? ''}</span> on the end, or ask people to type the
                    code when they sign up.
                  </p>
                </div>
                <p className="text-sm text-[var(--color-fg)]">
                  {account.referred === 1 ? '1 person' : `${account.referred} people`} signed up through you, and {account.paying} of them paid.
                </p>
                {account.balances.length > 0 && (
                  <ul className="space-y-1 text-sm text-[var(--color-fg)]">
                    {account.balances.map((b) => (
                      <li key={b.currency}>
                        Earned {formatMoney(b.balance, b.currency, locale)}, of which {formatMoney(b.payable, b.currency, locale)} can be paid out now.
                      </li>
                    ))}
                  </ul>
                )}
                {account.payouts.length > 0 && (
                  <div>
                    <p className="text-sm text-[var(--color-fg)]">Payouts</p>
                    <ul className="divide-y divide-[var(--color-border)]">
                      {account.payouts.map((p) => (
                        <li key={p.id} className="flex justify-between py-2 text-sm text-[var(--color-fg)]">
                          <span>{formatDate(p.createdAt, locale, PORTAL_TIME_ZONE)}</span>
                          <span>
                            {formatMoney(p.amount, p.currency, locale)}
                            {p.status === 'VOIDED' && <span className="ml-2 text-[var(--color-muted-fg)]">voided</span>}
                          </span>
                        </li>
                      ))}
                    </ul>
                  </div>
                )}
                <p className={mutedCls}>{appName} pays you directly. Commission is held for a while first, so a refund can take it back.</p>
              </div>
            </Card>
          );
        })
      )}
    </div>
  );
}
