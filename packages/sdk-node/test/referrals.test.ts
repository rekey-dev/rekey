/**
 * `rekey.referrals` against a fake API: the request each method makes and what it returns.
 */

import { describe, expect, it, vi } from 'vitest';
import { Rekey } from '../src/index.js';

function ok(data: unknown): Response {
  return new Response(JSON.stringify({ success: true, data }), { status: 200, headers: { 'content-type': 'application/json' } });
}

function recorder(data: unknown) {
  const fetchSpy = vi.fn().mockResolvedValue(ok(data));
  const rekey = new Rekey({ apiUrl: 'https://api.example.com', secretKey: 'rp_live_token', fetch: fetchSpy as unknown as typeof fetch });
  const sent = () => {
    const [url, init] = fetchSpy.mock.calls[0]! as [string, RequestInit];
    const headers = init.headers as Record<string, string>;
    return { url, method: init.method, headers, body: init.body === undefined ? undefined : JSON.parse(init.body as string) };
  };
  return { rekey, sent };
}

describe('rekey.referrals', () => {
  it('records a click with the code and returns the token', async () => {
    const { rekey, sent } = recorder({ token: 't1', expiresAt: '2027-01-01T00:00:00.000Z', attributionModel: 'FIRST_TOUCH' });
    expect(await rekey.referrals.recordClick('ada-20')).toEqual({ token: 't1', expiresAt: '2027-01-01T00:00:00.000Z', attributionModel: 'FIRST_TOUCH' });
    expect(sent()).toMatchObject({ url: 'https://api.example.com/api/v1/referrals/clicks', method: 'POST', body: { code: 'ada-20' } });
  });

  it('attributes a buyer through the server route with the secret key', async () => {
    const { rekey, sent } = recorder({ attributed: true });
    expect(await rekey.referrals.attribute({ endUserId: 'eu_1', token: 't1' })).toEqual({ attributed: true });
    const request = sent();
    expect(request).toMatchObject({ url: 'https://api.example.com/api/v1/referrals/attribute', method: 'POST', body: { endUserId: 'eu_1', token: 't1' } });
    expect(request.headers.Authorization).toBe('Bearer rp_live_token');
    expect(request.headers['X-Rekey-User-Token']).toBeUndefined();
  });

  it('reads the partner dashboard as the end user and returns the list of accounts', async () => {
    const account = { programName: 'Partners', referred: 3, paying: 1, balances: [], payouts: [] };
    const { rekey, sent } = recorder({ partners: [account] });
    expect(await rekey.referrals.partner('user-jwt')).toEqual([account]);
    expect(sent()).toMatchObject({ url: 'https://api.example.com/api/v1/referrals/me', method: 'GET', body: undefined });
    expect(sent().headers['X-Rekey-User-Token']).toBe('user-jwt');
  });

  it('joins a program by key as the end user', async () => {
    const { rekey, sent } = recorder({ id: 'rp_1', codes: [] });
    await rekey.referrals.join('user-jwt', 'partner program');
    expect(sent()).toMatchObject({ url: 'https://api.example.com/api/v1/referrals/programs/partner%20program/join', method: 'POST' });
    expect(sent().headers['X-Rekey-User-Token']).toBe('user-jwt');
  });
});
