/**
 * The referrals page: a partner sees their code, how many people they brought
 * and what they earned; a customer with a join link can join; and the page
 * exists only for an application that runs a referral program.
 */

import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const state = { signedIn: true, referrals: true };

vi.mock('next/headers', () => ({
  cookies: async () => ({ get: (name: string) => (name === 'rekey_portal_access' ? { name, value: 'at' } : undefined) }),
  headers: async () => new Headers({ 'accept-language': 'en-GB' }),
}));
vi.mock('@/lib/config', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/config')>()),
  getPortalConfig: async () => ({
    slug: 'acme',
    name: 'Acme',
    publishableKey: 'pk_test',
    billingEnabled: true,
    billingSubject: 'user',
    branding: {},
    referrals: state.referrals,
    auth: {},
  }),
}));
vi.mock('@/lib/env', () => ({ portalBaseUrl: () => 'https://portal.example', rekeyApiUrl: () => 'https://api.example' }));
vi.mock('@/lib/client-ip', () => ({ API_TIMEOUT_MS: 1000, forwardedClientHeaders: async () => ({}), publishableKeyCallHeaders: async () => ({}) }));
vi.mock('@/lib/two-factor', () => ({ redirectWhileTwoFactorOutstanding: async () => undefined }));
vi.mock('@/lib/profile-completion', () => ({ redirectWhileProfileOutstanding: async () => undefined }));
vi.mock('next/navigation', () => ({
  redirect: (to: string) => {
    throw new Error(`REDIRECT ${to}`);
  },
  notFound: () => {
    throw new Error('NOT FOUND');
  },
}));
vi.mock('@/lib/session', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/session')>()),
  getPortalUser: async () => (state.signedIn ? { accessToken: 'at', user: { email: 'a@example.com' } } : null),
  getAccessToken: async () => (state.signedIn ? 'at' : null),
}));

const { default: ReferralsPage } = await import('@/app/(portal)/[slug]/referrals/page');
const { joinProgramAction } = await import('@/lib/referral-actions');

const ACCOUNT = {
  partner: { id: 'rp_1', programKey: 'partners', status: 'APPROVED', codes: [{ id: 'c1', code: 'sam-sends', disabledAt: null }, { id: 'c2', code: 'old', disabledAt: '2026-01-01T00:00:00Z' }] },
  programName: 'Partner program',
  referred: 3,
  paying: 1,
  balances: [{ currency: 'USD', balance: 600, payable: 400 }],
  payouts: [{ id: 'po1', amount: 400, currency: 'USD', status: 'RECORDED', createdAt: '2026-12-01T00:00:00Z' }],
};

const calls: Array<{ method: string; path: string }> = [];
function api(partners: unknown[] | null, join: () => Response = () => Response.json({ success: true, data: ACCOUNT.partner })) {
  return vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const url = new URL(String(input));
    calls.push({ method: init?.method ?? 'GET', path: url.pathname });
    if (url.pathname === '/api/v1/referrals/me') {
      return partners === null ? Response.json({ success: false, error: { code: 'X' } }, { status: 500 }) : Response.json({ success: true, data: { partners } });
    }
    if (url.pathname.startsWith('/api/v1/referrals/programs/')) return join();
    throw new Error(`unexpected call to ${url.pathname}`);
  });
}

async function render(searchParams: Record<string, string> = {}): Promise<string> {
  return renderToStaticMarkup(await ReferralsPage({ params: Promise.resolve({ slug: 'acme' }), searchParams: Promise.resolve(searchParams) }));
}

async function thrownBy(run: () => Promise<unknown>): Promise<string> {
  try {
    await run();
  } catch (err) {
    return (err as Error).message;
  }
  throw new Error('nothing thrown');
}

beforeEach(() => {
  state.signedIn = true;
  state.referrals = true;
  calls.length = 0;
});
afterEach(() => vi.restoreAllMocks());

describe('a partner\'s page', () => {
  it('shows the active code, the people brought, what was earned and paid', async () => {
    api([ACCOUNT]);
    const html = await render();
    expect(html).toContain('sam-sends');
    expect(html).not.toContain('>old<');
    expect(html).toContain('3 people signed up through you, and 1 of them paid.');
    expect(html).toContain('Earned $6.00, of which $4.00 can be paid out now.');
    expect(html).toContain('Dec 1, 2026');
  });

  it('says so when the customer is not a partner', async () => {
    api([]);
    expect(await render()).toContain('You are not a partner in any of Acme&#x27;s referral programs.');
  });

  it('does not exist for an application without a referral program', async () => {
    state.referrals = false;
    api([]);
    expect(await thrownBy(() => render())).toBe('NOT FOUND');
  });

  it('sends a signed-out visitor to sign-in, asking to come back here', async () => {
    state.signedIn = false;
    expect(await thrownBy(() => render())).toBe('REDIRECT /acme/login?return=referrals');
  });
});

describe('joining from a link', () => {
  it('offers to join a program the customer is not in, and not one they are', async () => {
    api([]);
    expect(await render({ join: 'partners' })).toContain('>Join<');
    api([ACCOUNT]);
    expect(await render({ join: 'partners' })).not.toContain('>Join<');
  });

  it('joins and comes back to the page', async () => {
    api([]);
    expect(await thrownBy(() => joinProgramAction('acme', 'partners'))).toBe('REDIRECT /acme/referrals?joined=1');
    expect(calls).toContainEqual({ method: 'POST', path: '/api/v1/referrals/programs/partners/join' });
  });

  it('sends nothing for a key the API could not have issued', async () => {
    api([]);
    expect(await thrownBy(() => joinProgramAction('acme', '../admin'))).toBe('REDIRECT /acme/referrals?error=REFERRAL_PROGRAM_NOT_FOUND');
    expect(calls).toEqual([]);
  });
});
