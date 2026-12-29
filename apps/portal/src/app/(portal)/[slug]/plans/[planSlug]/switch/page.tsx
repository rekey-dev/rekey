/**
 * `/<slug>/plans/<planSlug>/switch?sub=…`: what moving to this plan costs, as
 * the payment provider works it out, before the customer agrees to it.
 */

import * as React from 'react';
import { headers } from 'next/headers';
import { redirect } from 'next/navigation';
import { RekeyError } from '@rekey.dev/react';
import { Banner } from '@/components/banner';
import { Card } from '@/components/card';
import { SwitchPlanButton } from '@/components/switch-plan-button';
import { changePlanAction } from '@/lib/actions';
import { decodedSegment, managedBillingOrg } from '@/lib/billing-subject';
import { checkoutLocale } from '@/lib/checkout-format';
import { getPortalConfig } from '@/lib/config';
import { PORTAL_TIME_ZONE } from '@/lib/format';
import { activeOrganizationOf } from '@/lib/organizations';
import { switchRefusal, switchTerms } from '@/lib/plan-switch';
import { redirectWhileProfileOutstanding } from '@/lib/profile-completion';
import { getPortalUser, portalClientFor } from '@/lib/session';
import { redirectWhileTwoFactorOutstanding } from '@/lib/two-factor';

export default async function SwitchPlanPage({
  params,
  searchParams,
}: {
  params: Promise<{ slug: string; planSlug: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}): Promise<React.JSX.Element> {
  const { slug, planSlug: segment } = await params;
  const sp = await searchParams;
  const planSlug = decodedSegment(segment);
  const subscriptionId = typeof sp.sub === 'string' ? sp.sub : null;
  const session = await getPortalUser(slug);
  if (!session) redirect(`/${slug}/login`);
  await redirectWhileTwoFactorOutstanding(slug, session.accessToken);
  await redirectWhileProfileOutstanding(slug, session.user, null);

  const config = await getPortalConfig(slug);
  const client = await portalClientFor(slug);
  if (!config || !client || !config.billingEnabled || planSlug === null || subscriptionId === null) redirect(`/${slug}`);
  const team =
    config.billingSubject === 'org' ? await managedBillingOrg(client, session.accessToken, activeOrganizationOf(session.user)) : null;
  if (config.billingSubject === 'org' && team === null) redirect(`/${slug}`);
  const orgId = team?.id ?? null;

  const result = await client
    .previewSubscriptionPlanChange(session.accessToken, { planSlug, subscriptionId, ...(orgId && { organizationId: orgId }) })
    .then((preview) => ({ preview, refused: null }))
    .catch((err: unknown) => {
      if (!(err instanceof RekeyError)) throw err;
      const status = (err.details as { status?: unknown } | undefined)?.status;
      return { preview: null, refused: switchRefusal(err.code, typeof status === 'string' ? status : undefined) };
    });
  const locale = checkoutLocale((await headers()).get('accept-language'));
  const failed = typeof sp.error === 'string' ? switchRefusal(sp.error) : null;

  return (
    <div className="space-y-6">
      <h1 className="portal-title">{result.preview ? `Switch to ${result.preview.newPlan.name}` : 'Switch plan'}</h1>
      {failed && <Banner tone="error">{failed}</Banner>}
      {result.refused !== null && result.refused !== failed && <Banner tone="error">{result.refused}</Banner>}
      {result.preview && (
        <Card className="space-y-4">
          <p className="text-sm text-[var(--color-muted-fg)]">
            You are on {result.preview.currentPlan.name}. The new plan starts as soon as you confirm.
          </p>
          <div className="space-y-1 text-[var(--color-fg)]">
            {switchTerms(result.preview, locale, PORTAL_TIME_ZONE).map((term) => (
              <p key={term}>{term}</p>
            ))}
          </div>
          {result.preview.amountDueNow > 0 && (
            <p className="text-sm text-[var(--color-muted-fg)]">The card you already pay with is charged.</p>
          )}
          <SwitchPlanButton planName={result.preview.newPlan.name} change={changePlanAction.bind(null, slug, orgId, subscriptionId, planSlug)} />
        </Card>
      )}
      <p className="text-sm">
        <a href={`/${slug}`} className="portal-link">
          Back to your account
        </a>
      </p>
    </div>
  );
}
