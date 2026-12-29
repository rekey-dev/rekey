/** Switching plan in the portal: who is offered it, what they are told, and where the button leads. */

import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { RekeyError } from '@rekey.dev/react';
import type { PlanChangePreviewDto } from '@rekey.dev/shared-types';
import { planSwitchPath, switchableSubscription, switchRefusal, switchTerms } from '@/lib/plan-switch';

const PREVIEW: PlanChangePreviewDto = {
  subscriptionId: 's_1',
  currentPlan: { slug: 'pro', name: 'Pro' },
  newPlan: { slug: 'team', name: 'Team', interval: 'YEAR' },
  currency: 'USD',
  amountDueNow: 9500,
  credit: 0,
  renewalAmount: 10_000,
  renewsAt: '2027-12-25T00:00:00.000Z',
  unusedTimeCredited: true,
};

const client = { previewSubscriptionPlanChange: vi.fn(), changeSubscriptionPlan: vi.fn() };
vi.mock('@/lib/session', () => ({
  getPortalUser: async () => ({ accessToken: 'at', user: {} }),
  portalClientFor: async () => client,
}));
vi.mock('@/lib/config', () => ({ getPortalConfig: async () => ({ name: 'Acme', billingSubject: 'user', billingEnabled: true, branding: {} }) }));
vi.mock('@/lib/actions', () => ({ changePlanAction: async () => '/' }));
vi.mock('next/headers', () => ({ headers: async () => new Headers({ 'accept-language': 'en-US' }) }));
vi.mock('@/lib/two-factor', () => ({ redirectWhileTwoFactorOutstanding: async () => undefined }));
vi.mock('@/lib/profile-completion', () => ({ redirectWhileProfileOutstanding: async () => undefined }));
vi.mock('next/navigation', () => ({
  redirect: (to: string) => {
    throw new Error(`REDIRECT ${to}`);
  },
}));

const { default: SwitchPlanPage } = await import('@/app/(portal)/[slug]/plans/[planSlug]/switch/page');
const render = async (query: Record<string, string> = { sub: 's_1' }): Promise<string> =>
  renderToStaticMarkup(
    await SwitchPlanPage({ params: Promise.resolve({ slug: 'acme', planSlug: 'team' }), searchParams: Promise.resolve(query) }),
  );

beforeEach(() => {
  client.previewSubscriptionPlanChange.mockReset().mockResolvedValue(PREVIEW);
});

describe('the page that asks before switching', () => {
  it('says what is paid today and what each renewal costs from when', async () => {
    const html = await render();
    expect(html).toContain('You pay $95.00 today.');
    expect(html).toContain('Then $100.00 every year from Dec 25, 2027.');
    expect(html).toContain('Switch to Team</button>');
    expect(client.previewSubscriptionPlanChange).toHaveBeenCalledWith('at', { planSlug: 'team', subscriptionId: 's_1' });
  });

  it('gives the reason in place of the button when the change is refused', async () => {
    client.previewSubscriptionPlanChange.mockRejectedValue(
      new RekeyError({ statusCode: 409, code: 'SUBSCRIPTION_CHANGE_NOT_ACTIVE', message: 'm', fix: 'f', details: { status: 'TRIALING' } } as never),
    );
    const html = await render();
    expect(html).toContain('once your free trial has ended');
    expect(html).not.toContain('<button');
  });

  it('says a declined card changed nothing, and lets them try again', async () => {
    const html = await render({ sub: 's_1', error: 'SUBSCRIPTION_CHANGE_PAYMENT_FAILED' });
    expect(html).toContain('your plan has not changed');
    expect(html).toContain('<button');
  });

  it('needs to know which subscription', async () => {
    await expect(render({})).rejects.toThrow('REDIRECT /acme');
  });
});

describe('what the customer is told', () => {
  it('names the credit of a cheaper plan', () => {
    expect(switchTerms({ ...PREVIEW, amountDueNow: 0, credit: 250 }, 'en-US', 'UTC')).toEqual([
      'You pay nothing today.',
      'Then $100.00 every year from Dec 25, 2027.',
      '$2.50 for the time you have already paid for is taken off your next payments.',
    ]);
  });

  it('says when the time left earns nothing back', () => {
    expect(switchTerms({ ...PREVIEW, unusedTimeCredited: false }, 'en-US', 'UTC').at(-1)).toContain('not refunded');
  });

  it('never shows a code', () => {
    expect(switchRefusal('SOMETHING_NEW')).not.toContain('SOMETHING_NEW');
  });
});

describe('which subscription is offered a switch', () => {
  const plans = [
    { id: 'p_pro', kind: 'SUBSCRIPTION', isFree: false },
    { id: 'p_pack', kind: 'CREDIT', isFree: false },
  ];
  const sub = { id: 's_1', planId: 'p_pro', status: 'ACTIVE', provider: 'stripe', providerSubId: 'sub_1', cancelAt: null };

  it('is the one recurring Stripe subscription, whatever was bought once beside it', () => {
    expect(switchableSubscription([sub, { ...sub, id: 's_2', planId: 'p_pack', providerSubId: 'pi_1' }], plans)?.id).toBe('s_1');
  });

  it.each([
    ['PayPal', [{ ...sub, provider: 'paypal' }]],
    ['a granted plan', [{ ...sub, providerSubId: null }]],
    ['two recurring plans', [sub, { ...sub, id: 's_2' }]],
  ])('is none for %s', (_name, held) => {
    expect(switchableSubscription(held, plans)).toBeNull();
  });

  it('is named in the link', () => {
    expect(planSwitchPath('acme', 'team', 's_1')).toBe('/acme/plans/team/switch?sub=s_1');
  });
});
