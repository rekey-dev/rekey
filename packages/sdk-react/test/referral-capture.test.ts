/**
 * `captureReferral`: the click it records from `?ref=`, the `rekey_ref` cookie
 * it keeps, and the attribution it sends and then clears.
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { RekeyBrowserClient } from '../src/client.js';
import { captureReferral } from '../src/referral-capture.js';

const reply = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

function setup(...responses: Response[]) {
  const fetchSpy = vi.fn();
  responses.forEach((r) => fetchSpy.mockResolvedValueOnce(r));
  const client = new RekeyBrowserClient({ apiUrl: 'https://api.example.com', publishableKey: 'rp_pub_demo', fetch: fetchSpy });
  const call = (i: number) => {
    const [url, init] = fetchSpy.mock.calls[i]! as [string, RequestInit];
    return { url, headers: init.headers as Record<string, string>, body: JSON.parse(init.body as string) as unknown };
  };
  return { client, fetchSpy, call };
}

const cookieSet = vi.spyOn(document, 'cookie', 'set');

afterEach(() => {
  document.cookie = 'rekey_ref=; Max-Age=0; Path=/';
  cookieSet.mockClear();
  window.history.replaceState(null, '', '/');
});

describe('captureReferral', () => {
  it('records ?ref= with the publishable key and keeps the token until the window closes', async () => {
    window.history.replaceState(null, '', '/?ref=ada-20');
    const expiresAt = new Date(Date.now() + 60 * 86_400_000).toISOString();
    const { client, call } = setup(reply(200, { success: true, data: { token: 'tok.1', expiresAt, attributionModel: 'FIRST_TOUCH' } }));

    expect(await captureReferral(client)).toBeNull();

    expect(call(0)).toMatchObject({ url: 'https://api.example.com/api/v1/referrals/clicks', body: { code: 'ada-20' } });
    expect(call(0).headers.Authorization).toBe('Bearer rp_pub_demo');
    const written = cookieSet.mock.calls[0]![0];
    expect(written).toMatch(/^rekey_ref=tok\.1; Max-Age=(5183999|5184000); Path=\/; SameSite=Lax$/);
    expect(document.cookie).toContain('rekey_ref=tok.1');
  });

  it('keeps the first token in a first-touch program and takes the newer one in a last-touch program', async () => {
    const expiresAt = new Date(Date.now() + 86_400_000).toISOString();
    window.history.replaceState(null, '', '/?ref=bo-10');
    document.cookie = 'rekey_ref=tok.first; Path=/';
    const first = setup(reply(200, { success: true, data: { token: 'tok.new', expiresAt, attributionModel: 'FIRST_TOUCH' } }));
    await captureReferral(first.client);
    expect(document.cookie).toContain('rekey_ref=tok.first');

    const last = setup(reply(200, { success: true, data: { token: 'tok.new', expiresAt, attributionModel: 'LAST_TOUCH' } }));
    await captureReferral(last.client);
    expect(document.cookie).toContain('rekey_ref=tok.new');
  });

  it('ignores a code the API does not know and keeps nothing', async () => {
    window.history.replaceState(null, '', '/?ref=nope');
    const { client } = setup(reply(404, { success: false, error: { code: 'REFERRAL_CODE_UNKNOWN', message: 'x' } }));
    await expect(captureReferral(client)).resolves.toBeNull();
    expect(document.cookie).not.toContain('rekey_ref');
  });

  it('sends the kept token once signed in, with the user token, then clears the cookie', async () => {
    document.cookie = 'rekey_ref=tok.2; Path=/';
    const { client, call } = setup(reply(200, { success: true, data: { attributed: true } }));

    expect(await captureReferral(client, 'user-jwt')).toEqual({ attributed: true });

    expect(call(0)).toMatchObject({ url: 'https://api.example.com/api/v1/referrals/attribution', body: { token: 'tok.2' } });
    expect(call(0).headers['X-Rekey-User-Token']).toBe('user-jwt');
    expect(document.cookie).not.toContain('rekey_ref');
  });

  it('clears a token the API refuses, and keeps it when the user token is refused', async () => {
    document.cookie = 'rekey_ref=tok.3; Path=/';
    const expired = setup(reply(401, { success: false, error: { code: 'USER_TOKEN_INVALID', message: 'x' } }));
    await expect(captureReferral(expired.client, 'old-jwt')).rejects.toMatchObject({ code: 'USER_TOKEN_INVALID' });
    expect(document.cookie).toContain('rekey_ref=tok.3');

    const invalid = setup(reply(400, { success: false, error: { code: 'REFERRAL_TOKEN_INVALID', message: 'x' } }));
    expect(await captureReferral(invalid.client, 'user-jwt')).toEqual({ attributed: false });
    expect(document.cookie).not.toContain('rekey_ref');
  });

  it('sends nothing when signed out with no ?ref=', async () => {
    document.cookie = 'rekey_ref=tok.4; Path=/';
    const { client, fetchSpy } = setup();
    expect(await captureReferral(client, null)).toBeNull();
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});
