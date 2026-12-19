/**
 * Pins the product nav: the eight items, every section page reachable under
 * one of them, configuration gathered under Settings, the pre-3.0 words
 * still searchable, Lifecycle's old URL still landing on Settings with its
 * query, and a scope entry for every section.
 */

import { readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';

let pathname = '/applications/app_1';

vi.mock('next/navigation', () => ({
  usePathname: () => pathname,
  redirect: (to: string) => {
    throw new Error(`NEXT_REDIRECT:${to}`);
  },
}));
vi.mock('@/components/Link', () => ({
  default: ({ href, children, ...rest }: { href: string; children: ReactNode; 'aria-current'?: string }) =>
    createElement('a', { href, 'aria-current': rest['aria-current'] }, children),
}));

import { APP_SECTION_GROUPS, SEG_SCOPE, sectionOffered } from '../src/lib/app-sections';
import { AppNav, AppSectionFrame } from '../src/components/AppNav';
import { APP_SECTIONS, matchingItems, paletteResults, type PaletteItem } from '../src/components/CommandPalette';
import LifecycleRedirect from '../src/app/(authed)/applications/[id]/lifecycle/page';

const segs = APP_SECTION_GROUPS.flatMap((g) => g.sections.map((s) => s.seg));

const sectionDirs = readdirSync(fileURLToPath(new URL('../src/app/(authed)/applications/[id]', import.meta.url)), {
  withFileTypes: true,
})
  .filter((d) => d.isDirectory())
  .map((d) => d.name);
const REDIRECT_ONLY_SECTIONS: Record<string, string> = { lifecycle: 'settings', 'profile-fields': 'onboarding' };

describe('Application nav', () => {
  it('has the eight items, in order', () => {
    expect(APP_SECTION_GROUPS.map((g) => g.label)).toEqual([
      'Home',
      'Customers',
      'Products and pricing',
      'Licences and devices',
      'Payments',
      'Emails',
      'Developers',
      'Settings',
    ]);
  });

  it('puts every section page under one item, or redirects it to a section that is', () => {
    for (const dir of sectionDirs) {
      const seg = REDIRECT_ONLY_SECTIONS[dir] ?? dir;
      expect(segs, dir).toContain(seg);
    }
    expect(new Set(segs).size).toBe(segs.length);
  });

  it('finds every section under its pre-3.0 nav words too', () => {
    const haystack = (seg: string): string => {
      const group = APP_SECTION_GROUPS.find((g) => g.sections.some((s) => s.seg === seg))!;
      const section = group.sections.find((s) => s.seg === seg)!;
      return `${group.label} ${section.label} ${section.keywords ?? ''}`.toLowerCase();
    };
    const formerNames: Array<[string, string]> = [
      ['end-users', 'end-users'],
      ['users', 'users'],
      ['organizations', 'organizations'],
      ['lists', 'audience'],
      ['auth', 'authentication methods'],
      ['revenue', 'billing overview'],
      ['dunning', 'dunning'],
      ['billing', 'billing setup'],
      ['licenses', 'licenses'],
      ['usage', 'billing'],
      ['requests', 'developer'],
      ['settings', 'lifecycle'],
    ];
    for (const [seg, words] of formerNames) expect(haystack(seg), seg).toContain(words);
  });

  it('no longer offers Lifecycle, and names Access by what it holds', () => {
    expect(segs).not.toContain('lifecycle');
    const access = APP_SECTION_GROUPS.flatMap((g) => g.sections).find((s) => s.seg === 'access');
    expect(access?.label).toBe('Allowed origins & IPs');
  });

  it('puts a section first in the palette when its old name is typed', () => {
    const items: PaletteItem[] = APP_SECTION_GROUPS.flatMap((g) =>
      g.sections.map((s) => ({ id: s.seg, label: s.label, group: g.label, href: s.seg, keywords: s.keywords ?? '' })),
    );
    expect(matchingItems('dunning', items).map((i) => i.id)).toEqual(['dunning']);
    expect(matchingItems('fldpay', items).map((i) => i.id)).toContain('dunning');
  });

  it('opens the section a common word names before one that only lists it as a keyword', () => {
    const items: PaletteItem[] = APP_SECTIONS.map((s) => ({
      id: s.seg,
      label: s.label,
      group: 'Current product',
      href: s.seg,
      keywords: s.keywords,
    }));
    const first = (q: string): string | undefined => matchingItems(q, items)[0]?.id;
    expect(first('pay')).toBe('payments');
    expect(first('set')).toBe('settings');
    expect(first('user')).toBe('end-users');
    expect(first('api')).toBe('api-keys');
    expect(first('web')).toBe('webhooks');
    for (const q of ['price', 'pricing', 'cost']) expect(first(q), q).toBe('plans');
    for (const q of ['free seat', 'free up seat', 'release device', 'release seat']) expect(first(q), q).toBe('licenses');
  });

  it('lists a customer whose name matches above the sections', () => {
    const items: PaletteItem[] = APP_SECTIONS.map((s) => ({ id: s.seg, label: s.label, group: 'Current product', href: s.seg, keywords: s.keywords }));
    const noah: PaletteItem = { id: 'end-user:eu_1', label: 'noah@example.com', group: 'Customers', href: '/applications/a/end-users/eu_1' };
    // "noah" also matches sections loosely; the customer still comes first.
    expect(paletteResults('noah', items, [noah])[0]?.id).toBe('end-user:eu_1');
    expect(paletteResults('noah', items, []).length).toBeGreaterThan(0);
  });

  it('keeps a section above a customer when the query starts its name', () => {
    const items: PaletteItem[] = APP_SECTIONS.map((s) => ({ id: s.seg, label: s.label, group: 'Current product', href: s.seg, keywords: s.keywords }));
    const dev: PaletteItem = { id: 'end-user:eu_2', label: 'dev.3@example.com', group: 'Customers', href: '/applications/a/end-users/eu_2' };
    expect(paletteResults('dev', items, [dev])[0]?.id).toBe('api-keys');
    expect(paletteResults('dev.3@', items, [dev])[0]?.id).toBe('end-user:eu_2');
  });

  it('declares a scope for every section it offers', () => {
    for (const seg of segs) expect(SEG_SCOPE).toHaveProperty(seg);
  });

  it('offers Support team and Support portal to owners and admins only, not to full access on the app', () => {
    for (const seg of ['support-team', 'support-portal']) {
      expect(sectionOffered(seg, { level: 'workspace-admin', scopes: null }), seg).toBe(true);
      expect(sectionOffered(seg, { level: 'APP_ADMIN', scopes: null }), seg).toBe(false);
      expect(sectionOffered(seg, { level: null, scopes: null }), seg).toBe(false);
    }
  });
});

function nav(path: string, billingEnabled = true, scopes: string[] | null = null): string {
  pathname = path;
  return renderToStaticMarkup(createElement(AppNav, { id: 'app_1', billingEnabled, scopes }));
}
const withoutIconsOrSpans = (html: string): string => html.replace(/<svg[^>]*>.*?<\/svg>/g, '').replace(/<\/?span[^>]*>/g, '');
const current = (html: string): string[] =>
  [...html.matchAll(/<a href="([^"]+)" aria-current="page"/g)].map((m) => m[1]!);

describe('AppNav second row', () => {
  it('marks the Email tab the path sits under', () => {
    expect(current(nav('/applications/app_1/email/logs'))).toContain('/applications/app_1/email/logs');
    expect(current(nav('/applications/app_1/email/custom/welcome'))).toContain('/applications/app_1/email/custom');
  });

  it('marks Templates on a per-event editor, which no tab names', () => {
    const html = nav('/applications/app_1/email/password_reset');
    // The Emails item, which opens on Templates, then the Templates tab itself.
    expect(current(html)).toEqual(['/applications/app_1/email/templates', '/applications/app_1/email/templates']);
  });

  it('links the active item to its first section, the way back from one customer or one payment', () => {
    expect(current(nav('/applications/app_1/end-users/eu_1/devices'))[0]).toBe('/applications/app_1/end-users');
    expect(current(nav('/applications/app_1/payments/pay_1'))[0]).toBe('/applications/app_1/payments');
  });

  it('opens Developers on keys, webhooks and requests, sets the rest apart, and leaves Imports out', () => {
    const html = nav('/applications/app_1/api-keys');
    const tabs = [...html.matchAll(/href="\/applications\/app_1\/([a-z-]+)"|role="(separator)"/g)].map((m) => m[1] ?? m[2]);
    expect(tabs.slice(tabs.lastIndexOf('api-keys'))).toEqual([
      'api-keys', 'webhooks', 'requests', 'separator', 'app-data', 'usage', 'separator', 'oauth-clients', 'mcp', 'separator', 'lemon-squeezy-import',
    ]);
  });

  it('keeps email sending under Settings and the mail itself under Emails', () => {
    expect(current(nav('/applications/app_1/email'))).toEqual(['/applications/app_1/settings', '/applications/app_1/email']);
    expect(current(nav('/applications/app_1/email/templates'))[0]).toBe('/applications/app_1/email/templates');
  });

  it('holds every page that configures the product under Settings, in headed runs', () => {
    const settings = APP_SECTION_GROUPS.find((g) => g.key === 'settings')!;
    expect(settings.sideNav).toBe(true);
    expect(settings.sections.map((s) => [s.heading, s.seg])).toEqual([
      [undefined, 'settings'],
      ['Sign-in and access', 'auth'],
      [undefined, 'oauth'],
      [undefined, 'roles'],
      [undefined, 'access'],
      ['Customer experience', 'onboarding'],
      [undefined, 'portal'],
      [undefined, 'support-portal'],
      [undefined, 'email'],
      ['Releases', 'release-setup'],
      ['Payments', 'billing'],
    ]);
    for (const s of settings.sections) expect(current(nav(`/applications/app_1/${s.seg}`))[0], s.seg).toBe('/applications/app_1/settings');
  });

  it('lists the Settings sections beside the page, marking the one you are on', () => {
    pathname = '/applications/app_1/billing/providers';
    const html = renderToStaticMarkup(
      createElement(AppSectionFrame, { id: 'app_1', billingEnabled: true, children: createElement('p', null, 'page') }),
    );
    expect(current(html)).toEqual(['/applications/app_1/billing']);
    expect(html).toContain('Sign-in and access');
    expect(html).toContain('<p>page</p>');
    pathname = '/applications/app_1/plans';
    expect(
      renderToStaticMarkup(createElement(AppSectionFrame, { id: 'app_1', billingEnabled: true, children: createElement('p', null, 'page') })),
    ).toBe('<div><p>page</p></div>');
  });

  it('shows Imports while you stand on it, and hides billing-gated tabs while billing is off', () => {
    expect(nav('/applications/app_1/imports')).toContain('/applications/app_1/imports"');
    expect(nav('/applications/app_1/billing', false)).not.toContain('/applications/app_1/plans"');
  });

  it('offers the Lemon Squeezy import while billing is off, since the import itself works then', () => {
    expect(nav('/applications/app_1/api-keys', false)).toContain('/applications/app_1/lemon-squeezy-import"');
  });

  it('while billing is off, sends an item with nothing left to Billing setup and marks it off', () => {
    const html = withoutIconsOrSpans(nav('/applications/app_1', false));
    expect(html).toContain('<a href="/applications/app_1/billing">Paymentsoff</a>');
    expect(html).toContain('<a href="/applications/app_1/billing">Licences and devicesoff</a>');
    expect(html).toContain('<a href="/applications/app_1/billing">Products and pricingoff</a>');
    expect(html).toContain('<a href="/applications/app_1/settings">Settings</a>');
  });

  it('while billing is off, drops an item whose only readable tabs need billing, unless it is all billing', () => {
    const html = withoutIconsOrSpans(nav('/applications/app_1', false, ['auth-config:read', 'overview:read']));
    expect(html).not.toContain('Products and pricing');
    expect(withoutIconsOrSpans(nav('/applications/app_1', false, ['billing:read', 'overview:read']))).toContain('>Paymentsoff</a>');
    // Portal needs billing; standing on it keeps its tab in the Settings row.
    expect(nav('/applications/app_1/portal', false, ['auth-config:read'])).toContain('href="/applications/app_1/portal" aria-current="page"');
    expect(nav('/applications/app_1/auth', false, ['auth-config:read'])).not.toContain('/applications/app_1/portal"');
  });

  it('keeps a billing page under its own item while billing is off', () => {
    expect(withoutIconsOrSpans(nav('/applications/app_1/payments', false))).toContain(
      '<a href="/applications/app_1/billing" aria-current="page">Paymentsoff</a>',
    );
  });
});

describe('/lifecycle', () => {
  it('redirects to Settings and keeps the query', async () => {
    await expect(
      LifecycleRedirect({
        params: Promise.resolve({ id: 'app_1' }),
        searchParams: Promise.resolve({ promoted: '1', error: ['A', 'B'] }),
      }),
    ).rejects.toThrow('NEXT_REDIRECT:/applications/app_1/settings?promoted=1&error=A&error=B');
  });

  it('redirects without a dangling question mark when there is no query', async () => {
    await expect(
      LifecycleRedirect({ params: Promise.resolve({ id: 'app_1' }), searchParams: Promise.resolve({}) }),
    ).rejects.toThrow(/NEXT_REDIRECT:\/applications\/app_1\/settings$/);
  });
});
