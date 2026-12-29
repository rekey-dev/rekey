/**
 * `RekeyBrowserClient`'s 2.2.0 self-service surface: the free-tier claim, trial
 * eligibility, and the end-user device list.
 *
 * These are the calls that make a BACKENDLESS portal possible, so what is
 * pinned is the two-credential shape: the publishable key identifies the app,
 * the user's own token authorizes the act, and the secret key is nowhere near
 * the browser. A fake `fetch` keeps it hermetic.
 */

import { describe, expect, it, vi } from 'vitest';
import { RekeyBrowserClient, RekeyError } from '../src/client.js';

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function makeClient(fetchImpl: typeof fetch): RekeyBrowserClient {
  return new RekeyBrowserClient({
    apiUrl: 'https://api.example.com',
    publishableKey: 'rp_pub_demo',
    fetch: fetchImpl,
  });
}

const TOKEN = 'jwt.user.token';
const SUBSCRIPTION = { id: 'sub_1', planSlug: 'free', status: 'ACTIVE' };

describe('switching plan', () => {
  it('previews and changes with the user token, naming only what was given', async () => {
    const fetchSpy = vi.fn().mockImplementation(async () => jsonResponse(200, { success: true, data: SUBSCRIPTION }));
    const client = makeClient(fetchSpy);
    await client.previewSubscriptionPlanChange(TOKEN, { planSlug: 'team' });
    await client.changeSubscriptionPlan(TOKEN, { planSlug: 'team', subscriptionId: 'sub_1' });
    const sent = (fetchSpy.mock.calls as [string, RequestInit][]).map(([url, init]) => [new URL(url).pathname, JSON.parse(init.body as string)]);
    expect(sent).toEqual([
      ['/api/v1/billing/subscription/change/preview', { planSlug: 'team' }],
      ['/api/v1/billing/subscription/change', { planSlug: 'team', subscriptionId: 'sub_1' }],
    ]);
  });
});

describe('buying without an account', () => {
  it('sends the publishable key and no user token', async () => {
    const fetchSpy = vi.fn().mockResolvedValue(jsonResponse(200, { success: true, data: { url: 'https://pay.example/1' } }));
    const input = { planSlug: 'pro', successUrl: 'https://a.test/ok', cancelUrl: 'https://a.test/no' };
    expect((await makeClient(fetchSpy).createGuestCheckout(input)).url).toBe('https://pay.example/1');
    const [url, init] = fetchSpy.mock.calls[0]! as [string, RequestInit];
    expect(url).toBe('https://api.example.com/api/v1/billing/checkout/guest');
    const headers = init.headers as Record<string, string>;
    expect(headers.Authorization).toBe('Bearer rp_pub_demo');
    expect(headers).not.toHaveProperty('X-Rekey-User-Token');
    expect(JSON.parse(init.body as string)).toEqual(input);
  });
});

describe('subscribe', () => {
  it('sends the publishable key AND the user token, never a secret', async () => {
    const fetchSpy = vi.fn().mockResolvedValue(jsonResponse(201, { success: true, data: SUBSCRIPTION }));

    await makeClient(fetchSpy).subscribe(TOKEN);

    const [url, init] = fetchSpy.mock.calls[0]! as [string, RequestInit];
    expect(url).toBe('https://api.example.com/api/v1/billing/subscribe');
    expect(init.method).toBe('POST');
    const headers = init.headers as Record<string, string>;
    expect(headers.Authorization).toBe('Bearer rp_pub_demo');
    expect(headers['X-Rekey-User-Token']).toBe(TOKEN);
  });

  it('distinguishes a first activation (201) from an already-entitled caller (200)', async () => {
    // Same Subscription body under both codes, so a portal that grants starter
    // credits on "activated" would otherwise grant them on every page load.
    const created = vi.fn().mockResolvedValue(jsonResponse(201, { success: true, data: SUBSCRIPTION }));
    const existing = vi.fn().mockResolvedValue(jsonResponse(200, { success: true, data: SUBSCRIPTION }));

    await expect(makeClient(created).subscribe(TOKEN)).resolves.toEqual({
      subscription: SUBSCRIPTION,
      activated: true,
    });
    await expect(makeClient(existing).subscribe(TOKEN)).resolves.toMatchObject({ activated: false });
  });

  it('names the beneficiary organization when one is given', async () => {
    const fetchSpy = vi.fn().mockResolvedValue(jsonResponse(201, { success: true, data: SUBSCRIPTION }));

    await makeClient(fetchSpy).subscribe(TOKEN, { organizationId: 'org_7' });

    const init = fetchSpy.mock.calls[0]![1] as RequestInit;
    expect(JSON.parse(init.body as string)).toEqual({ organizationId: 'org_7' });
  });

  it('refuses without a publishable key rather than calling the API', async () => {
    const fetchSpy = vi.fn();
    const client = new RekeyBrowserClient({ apiUrl: 'https://api.example.com', fetch: fetchSpy });

    await expect(client.subscribe(TOKEN)).rejects.toMatchObject({
      code: 'CONFIG_MISSING_PUBLISHABLE_KEY',
    });
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});

describe('getTrialEligibility', () => {
  const BODY = {
    items: [{ planSlug: 'pro', trialDays: 14, eligible: true, reason: null, redeemedAt: null, endsAt: null }],
    page: { total: 1, limit: 50, offset: 0, hasMore: false },
    policy: 'once_per_application',
    provider: 'stripe',
  };

  it('returns items, policy and provider for the signed-in buyer', async () => {
    const fetchSpy = vi.fn().mockResolvedValue(jsonResponse(200, { success: true, data: BODY }));

    const result = await makeClient(fetchSpy).getTrialEligibility(TOKEN);

    const [url, init] = fetchSpy.mock.calls[0]! as [string, RequestInit];
    expect(url).toBe('https://api.example.com/api/v1/billing/trial-eligibility');
    expect((init.headers as Record<string, string>)['X-Rekey-User-Token']).toBe(TOKEN);
    expect(result.items[0]!.trialDays).toBe(14);
    expect(result.provider).toBe('stripe');
  });

  it('narrows to one plan and to an organization', async () => {
    const fetchSpy = vi.fn().mockResolvedValue(jsonResponse(200, { success: true, data: BODY }));

    await makeClient(fetchSpy).getTrialEligibility(TOKEN, { planSlug: 'pro', organizationId: 'org_7' });

    const query = new URL(fetchSpy.mock.calls[0]![0] as string).searchParams;
    expect(query.get('planSlug')).toBe('pro');
    expect(query.get('organizationId')).toBe('org_7');
  });
});

describe('listMyDevices / releaseMyDevice', () => {
  const DEVICE = {
    id: 'dev_1',
    applicationId: 'app_1',
    endUserId: 'eu_1',
    fingerprint: 'fp',
    label: 'Work laptop',
    status: 'ACTIVE',
    firstSeenAt: '2026-01-01T00:00:00.000Z',
    lastSeenAt: '2026-02-01T00:00:00.000Z',
    releasedAt: null,
    blockedAt: null,
    metadata: null,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-02-01T00:00:00.000Z',
  };

  it('lists the signed-in user own devices', async () => {
    const fetchSpy = vi.fn().mockResolvedValue(
      jsonResponse(200, {
        success: true,
        data: { items: [DEVICE], page: { total: 1, limit: 50, offset: 0, hasMore: false } },
      }),
    );

    const page = await makeClient(fetchSpy).listMyDevices(TOKEN);

    const [url, init] = fetchSpy.mock.calls[0]! as [string, RequestInit];
    expect(url).toBe('https://api.example.com/api/v1/users/me/devices/');
    expect((init.headers as Record<string, string>)['X-Rekey-User-Token']).toBe(TOKEN);
    expect(page.items[0]!.label).toBe('Work laptop');
  });

  it('filters by status', async () => {
    const fetchSpy = vi.fn().mockResolvedValue(
      jsonResponse(200, {
        success: true,
        data: { items: [], page: { total: 0, limit: 50, offset: 0, hasMore: false } },
      }),
    );

    await makeClient(fetchSpy).listMyDevices(TOKEN, { status: 'ACTIVE' });

    expect(new URL(fetchSpy.mock.calls[0]![0] as string).searchParams.get('status')).toBe('ACTIVE');
  });

  it('releases a device, the flow DEVICE_LIMIT_REACHED tells clients to offer', async () => {
    const fetchSpy = vi.fn().mockResolvedValue(
      jsonResponse(200, { success: true, data: { device: DEVICE, sessionsRevoked: 1 } }),
    );

    const result = await makeClient(fetchSpy).releaseMyDevice(TOKEN, 'dev_1');

    const [url, init] = fetchSpy.mock.calls[0]! as [string, RequestInit];
    expect(url).toBe('https://api.example.com/api/v1/users/me/devices/dev_1');
    expect(init.method).toBe('DELETE');
    expect(result.sessionsRevoked).toBe(1);
  });

  it('surfaces DEVICE_BLOCKED as a typed error', async () => {
    const fetchSpy = vi.fn().mockResolvedValue(
      jsonResponse(409, {
        success: false,
        error: { code: 'DEVICE_BLOCKED', message: 'Blocked.', fix: 'An operator must unblock it.' },
      }),
    );

    const err = await makeClient(fetchSpy)
      .releaseMyDevice(TOKEN, 'dev_1')
      .catch((e) => e as RekeyError);

    expect(err).toBeInstanceOf(RekeyError);
    expect(err.code).toBe('DEVICE_BLOCKED');
  });
});

describe('usage remaining and own credit ledger', () => {
  it('getUsageRemaining sends the publishable key and the user token', async () => {
    const fetchSpy = vi.fn().mockResolvedValue(jsonResponse(200, { success: true, data: { meters: [] } }));
    await makeClient(fetchSpy).getUsageRemaining(TOKEN, { meter: 'api_calls' });
    const [url, init] = fetchSpy.mock.calls[0]! as [string, RequestInit];
    expect(url).toBe('https://api.example.com/api/v1/usage/remaining?meter=api_calls');
    const headers = init.headers as Record<string, string>;
    expect(headers.Authorization).toBe('Bearer rp_pub_demo');
    expect(headers['X-Rekey-User-Token']).toBe(TOKEN);
  });

  it('listMyCreditLedger pages and names an organization', async () => {
    const fetchSpy = vi.fn().mockResolvedValue(
      jsonResponse(200, { success: true, data: { items: [], page: { total: 0, limit: 10, offset: 0, hasMore: false } } }),
    );
    await makeClient(fetchSpy).listMyCreditLedger(TOKEN, { organizationId: 'org_1', limit: 10 });
    const [url, init] = fetchSpy.mock.calls[0]! as [string, RequestInit];
    expect(url).toBe('https://api.example.com/api/v1/credits/me/ledger?organizationId=org_1&limit=10');
    expect((init.headers as Record<string, string>)['X-Rekey-User-Token']).toBe(TOKEN);
  });
});

describe('listBillingProviders', () => {
  const LIST = { country: null, routedProvider: 'stripe', providers: [] };
  const called = async (opts?: { country?: string; planSlug?: string }): Promise<[URL, Record<string, string>]> => {
    const fetchSpy = vi.fn().mockResolvedValue(jsonResponse(200, { success: true, data: LIST }));
    await makeClient(fetchSpy).listBillingProviders(opts);
    const [url, init] = fetchSpy.mock.calls[0]! as [string, RequestInit];
    return [new URL(url), init.headers as Record<string, string>];
  };

  it('sends planSlug so the API lists only providers that can charge that plan', async () => {
    const [url] = await called({ planSlug: 'pro monthly' });
    expect(url.pathname).toBe('/api/v1/billing/providers');
    expect(url.searchParams.get('planSlug')).toBe('pro monthly');
    expect(url.searchParams.has('country')).toBe(false);
  });

  it('sends country and planSlug together, in the query only', async () => {
    const [url, headers] = await called({ country: 'in', planSlug: 'pro' });
    expect(url.searchParams.get('country')).toBe('IN');
    expect(url.searchParams.get('planSlug')).toBe('pro');
    expect(headers['x-country']).toBeUndefined();
  });

  it('sends no query at all when nothing is asked', async () => {
    const [url, headers] = await called();
    expect(url.search).toBe('');
    expect(headers['x-country']).toBeUndefined();
  });
});
