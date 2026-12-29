/**
 * The Subscriptions page asks the API for the chosen view and plan, carries
 * both into the CSV link and the other views, and writes each row's next date
 * in words.
 */

import { createElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const paths: string[] = [];
let items: unknown[] = [];

vi.mock('@/lib/api', () => ({
  getApplication: async () => ({ billingConfig: { enabled: true } }),
  api: async (call: { path: string }) => {
    paths.push(call.path);
    return { items, page: { limit: 25, offset: 0, hasMore: false } };
  },
}));
vi.mock('@/app/(authed)/applications/[id]/billing/shared', () => ({
  getPlans: async () => ({ items: [{ id: 'plan_1', name: 'Pro' }] }),
  providerLabel: (_: unknown, name: string) => name,
}));
vi.mock('@/components/BillingModeBanner', () => ({ BillingModeBanner: () => null }));
vi.mock('@/components/Pager', () => ({ Pager: () => null, readPageSize: () => 25, DEFAULT_PAGE_SIZE: 25 }));
vi.mock('@/components/Link', () => ({
  default: ({ href, children }: { href: string; children: ReactNode }) => createElement('a', { href }, children),
}));

const { default: SubscriptionsPage } = await import('@/app/(authed)/applications/[id]/subscriptions/page');

const row = (over: Record<string, unknown>) => ({
  id: `s_${Math.random()}`,
  endUserId: 'eu_1',
  endUserEmail: 'ana@example.com',
  plan: { id: 'plan_1', slug: 'pro', name: 'Pro', kind: 'SUBSCRIPTION', interval: 'MONTH' },
  status: 'ACTIVE',
  price: { amount: 1900, currency: 'USD' },
  provider: 'stripe',
  nextEvent: 'renews',
  nextEventAt: '2027-01-14T00:00:00.000Z',
  createdAt: '2026-12-01T00:00:00.000Z',
  ...over,
});

const render = async (sp: Record<string, string>): Promise<string> =>
  renderToStaticMarkup(
    await SubscriptionsPage({ params: Promise.resolve({ id: 'app_1' }), searchParams: Promise.resolve(sp) }),
  ).replaceAll('&amp;', '&');

describe('Subscriptions page', () => {
  beforeEach(() => {
    paths.length = 0;
    items = [];
  });

  it('opens on live subscriptions, and ignores a view it does not know', async () => {
    await render({});
    await render({ view: 'constructor' });
    for (const path of paths) expect(path).toContain('/applications/app_1/subscriptions?view=live&');
  });

  it('carries the view and the plan into the request, the CSV and the other views', async () => {
    const html = await render({ view: 'renewing', planId: 'plan_1' });
    expect(paths[0]).toContain('view=renewing&planId=plan_1');
    expect(html).toContain('/subscriptions/export?view=renewing&planId=plan_1"');
    expect(html).toContain('/subscriptions?view=past_due&planId=plan_1"');
    expect(html).toMatch(/aria-current="true"[^>]*>Renewing in 30 days/);
  });

  it('says what happens next, and links the customer', async () => {
    items = [
      row({}),
      row({ status: 'TRIALING', nextEvent: 'trial_ends', nextEventAt: '2026-12-28T00:00:00.000Z' }),
      row({ status: 'PAST_DUE', nextEvent: null, nextEventAt: null }),
      row({ price: null, provider: null, nextEvent: null, nextEventAt: null }),
    ];
    const html = await render({});
    for (const words of ['Renews 2027-01-14', 'Trial ends 2026-12-28', 'Waiting for payment', 'Nothing scheduled', 'No price recorded']) {
      expect(html).toContain(words);
    }
    expect(html).toContain('href="/applications/app_1/end-users/eu_1"');
  });
});
