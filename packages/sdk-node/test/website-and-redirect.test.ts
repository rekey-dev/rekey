/**
 * What a website next to a desktop app sends: the website's address on every
 * call its server makes, and the redirect URI and PKCE proof of a sign-in that
 * returns to the desktop app.
 */

import { describe, expect, it, vi } from 'vitest';
import { Rekey, WEBSITE_HEADER } from '../src/index.js';

const DESKTOP = 'http://127.0.0.1:47613/oauth/callback';

function client(config: { website?: string } = {}) {
  const fetchImpl = vi.fn(async () => Response.json({ success: true, data: {} }));
  const rekey = new Rekey({ apiUrl: 'https://api.test', secretKey: 'rp_test_x', fetch: fetchImpl, ...config });
  const init = (call = 0) => (fetchImpl.mock.calls[call] as unknown as [string, RequestInit])[1];
  return {
    rekey,
    header: (call = 0) => new Headers(init(call).headers as HeadersInit).get(WEBSITE_HEADER),
    body: (call = 0) => JSON.parse(String(init(call).body)) as unknown,
  };
}

describe('website', () => {
  it('goes out on every call, sign-in and refresh alike, and survives with()', async () => {
    const { rekey, header } = client({ website: 'https://acme.example' });
    await rekey.auth.signIn({ email: 'a@b.co', password: 'pw' });
    await rekey.with({ clientIp: '203.0.113.9' }).auth.refresh('rt');
    expect([header(0), header(1)]).toEqual(['https://acme.example', 'https://acme.example']);
  });

  it('can be named for one client only, and is not sent otherwise', async () => {
    const { rekey, header } = client();
    await rekey.auth.refresh('rt');
    await rekey.with({ website: 'https://acme.example' }).auth.refresh('rt');
    expect([header(0), header(1)]).toEqual([null, 'https://acme.example']);
  });
});

describe('a provider sign-in that returns to a desktop app', () => {
  it('sends the redirect URI and PKCE fields on both steps, for a sign-in and for a link', async () => {
    const { rekey, body } = client();
    await rekey.auth.startOAuth('google', 's', { redirectUri: DESKTOP, codeChallenge: 'ch' });
    await rekey.auth.completeOAuth('google', 'c', {
      redirectUri: DESKTOP,
      codeVerifier: 'v',
      device: { fingerprint: 'fp' },
    });
    await rekey.auth.startOAuthLink('at', 'google', 's', { redirectUri: DESKTOP, codeChallenge: 'ch' });
    await rekey.auth.completeOAuthLink('at', 'google', 'c', { redirectUri: DESKTOP, codeVerifier: 'v' });
    expect(body(0)).toEqual({ state: 's', redirectUri: DESKTOP, codeChallenge: 'ch' });
    expect(body(1)).toEqual({ code: 'c', redirectUri: DESKTOP, codeVerifier: 'v', device: { fingerprint: 'fp' } });
    expect(body(2)).toEqual({ state: 's', redirectUri: DESKTOP, codeChallenge: 'ch' });
    expect(body(3)).toEqual({ code: 'c', redirectUri: DESKTOP, codeVerifier: 'v' });
  });

  it('sends only the state and the code without options', async () => {
    const { rekey, body } = client();
    await rekey.auth.startOAuth('google', 's');
    await rekey.auth.completeOAuth('google', 'c');
    expect([body(0), body(1)]).toEqual([{ state: 's' }, { code: 'c' }]);
  });
});
