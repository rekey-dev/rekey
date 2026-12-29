/** "Download my data" hands the signed-in customer their data as a file. */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const state = { signedIn: true };
const customerCall = vi.fn();
vi.mock('@/lib/config', () => ({ getPortalConfig: async () => ({ slug: 'acme', publishableKey: 'rp_pub_x' }) }));
vi.mock('@/lib/session', () => ({ getPortalUser: async () => (state.signedIn ? { accessToken: 'at' } : null) }));
vi.mock('@/lib/customer-call', () => ({ customerCall: async (...args: unknown[]) => customerCall(...args) as unknown }));

const { GET } = await import('@/app/(portal)/[slug]/profile/data/route');
const { dataDownloadErrorCopy } = await import('@/lib/profile-copy');
const download = (slug = 'acme') =>
  GET(new Request(`https://portal.example/${slug}/profile/data`), { params: Promise.resolve({ slug }) });

describe('download my data', () => {
  beforeEach(() => {
    state.signedIn = true;
  });
  afterEach(() => {
    customerCall.mockReset();
  });

  it('asks with the customer’s own session and answers with a file nothing caches', async () => {
    customerCall.mockResolvedValue({ ok: true, data: { account: { email: 'a@example.com' } } });
    const res = await download();
    expect(customerCall.mock.calls[0]!.slice(1)).toEqual(['at', 'GET', '/api/v1/users/me/export']);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-disposition')).toBe('attachment; filename="acme-my-data.json"');
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(await res.json()).toEqual({ account: { email: 'a@example.com' } });
  });

  it('goes back to the profile page with the reason when the API refuses', async () => {
    customerCall.mockResolvedValue({ ok: false, code: 'RATE_LIMITED', retryAfterSeconds: 90 });
    const res = await download();
    expect(res.status).toBe(303);
    expect(res.headers.get('location')).toBe('/acme/profile?data_error=RATE_LIMITED&retry=90');
    expect(dataDownloadErrorCopy('RATE_LIMITED', 90)).toContain('Too many attempts');
    expect(dataDownloadErrorCopy('HTTP_500')).toContain('could not be downloaded');
  });

  it('sends a signed-out visitor to sign in, and refuses a crafted slug', async () => {
    state.signedIn = false;
    expect((await download()).headers.get('location')).toBe('/acme/login');
    expect((await download('/evil.example')).status).toBe(404);
    expect(customerCall).not.toHaveBeenCalled();
  });
});
