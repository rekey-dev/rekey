/**
 * `<RekeyProvider getToken>` / `refreshUrl`: the access token is replaced
 * before it expires and once when the API refuses it, from the developer's own
 * server, and the user is signed out when that server says the session is over.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, render, screen } from '@testing-library/react';
import { StrictMode } from 'react';
import { RekeyProvider, type RekeyProviderProps } from '../src/context.js';
import { RekeyError } from '../src/client.js';
import { useRekey, useUser } from '../src/hooks.js';
import { fakeUser } from './helpers.js';

const NOW = new Date('2026-06-01T12:00:00.000Z');
const FIFTEEN_MINUTES = 15 * 60;

function jwt(name: string, secondsLeft = FIFTEEN_MINUTES, sub = 'eu_123'): string {
  const exp = Math.floor(Date.now() / 1000) + secondsLeft;
  return `h.${btoa(JSON.stringify({ sub, exp, jti: name })).replace(/=+$/, '')}.s`;
}

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

const expired = (): Response =>
  json(401, { success: false, error: { code: 'USER_TOKEN_INVALID', message: 'expired' } });

const refused = new Set<string>();
const sentTokens: string[] = [];
const api = vi.fn(async (_url: string, init?: RequestInit): Promise<Response> => {
  const token = (init?.headers as Record<string, string>)['X-Rekey-User-Token'] ?? '';
  sentTokens.push(token);
  return refused.has(token) ? expired() : json(200, { success: true, data: fakeUser });
});

let rekey: ReturnType<typeof useRekey>;
function Probe(): React.JSX.Element {
  rekey = useRekey();
  const { signedIn, loading } = useUser();
  return <p data-testid="state">{loading ? 'loading' : signedIn ? 'signed in' : 'signed out'}</p>;
}
const state = (): string | null => screen.getByTestId('state').textContent;

function provider(props: Partial<RekeyProviderProps>): React.JSX.Element {
  return (
    <RekeyProvider apiUrl="https://api.example.com" publishableKey="rp_pub_demo" {...props}>
      <Probe />
    </RekeyProvider>
  );
}

async function mount(props: Partial<RekeyProviderProps>): Promise<ReturnType<typeof render>> {
  const view = render(provider(props));
  await act(() => vi.advanceTimersByTimeAsync(0));
  return view;
}
const elapse = (seconds: number): Promise<void> => act(() => vi.advanceTimersByTimeAsync(seconds * 1000));

beforeEach(() => {
  vi.useFakeTimers({ now: NOW });
  vi.stubGlobal('fetch', api);
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  api.mockClear();
  refused.clear();
  sentTokens.length = 0;
});

describe('refresh before expiry', () => {
  it('asks for a new token a minute before the old one expires, then again for the next', async () => {
    const second = jwt('second', 2 * FIFTEEN_MINUTES - 60);
    const getToken = vi.fn().mockResolvedValueOnce(second).mockResolvedValue(jwt('third', 60 * 60));
    await mount({ accessToken: jwt('first'), getToken });

    await elapse(FIFTEEN_MINUTES - 61);
    expect(getToken).not.toHaveBeenCalled();
    await elapse(1);
    expect(getToken).toHaveBeenCalledTimes(1);
    await expect(rekey.getAccessToken()).resolves.toBe(second);

    await elapse(FIFTEEN_MINUTES);
    expect(getToken).toHaveBeenCalledTimes(2);
  });

  it('stops when the provider unmounts', async () => {
    const getToken = vi.fn();
    const view = await mount({ accessToken: jwt('first'), getToken });
    view.unmount();
    await elapse(FIFTEEN_MINUTES);
    expect(getToken).not.toHaveBeenCalled();
  });

  it('does not refresh in a loop when the device clock is ahead', async () => {
    const getToken = vi.fn(async () => jwt('late', -300));
    await mount({ accessToken: jwt('first', -300), getToken });
    await elapse(3600);
    await rekey.getAccessToken();
    expect(getToken).toHaveBeenCalledTimes(1);
  });

  it('keeps the user and tries again when the refresh could not be made', async () => {
    const onSignedOut = vi.fn();
    const getToken = vi.fn().mockRejectedValueOnce(new Error('offline')).mockResolvedValue(jwt('second', 3600));
    await mount({ accessToken: jwt('first'), getToken, onSignedOut });

    await elapse(FIFTEEN_MINUTES - 60);
    expect(state()).toBe('signed in');
    await elapse(30);
    expect(getToken).toHaveBeenCalledTimes(2);
    expect(state()).toBe('signed in');
    expect(onSignedOut).not.toHaveBeenCalled();
  });
});

describe('a call refused with an expired token', () => {
  it('refreshes once for several calls at the same time and retries each with the new token', async () => {
    const first = jwt('first');
    const second = jwt('second', 3600);
    const getToken = vi.fn(async () => second);
    await mount({ accessToken: first, getToken });
    refused.add(first);
    sentTokens.length = 0;

    await Promise.all([1, 2, 3].map(() => rekey.client.listPayments(first)));

    expect(getToken).toHaveBeenCalledTimes(1);
    expect(sentTokens).toEqual([first, first, first, second, second, second]);
  });

  it('uses the token it already holds for a caller still passing an old one', async () => {
    const first = jwt('first');
    const getToken = vi.fn(async () => jwt('second', 3600));
    await mount({ accessToken: first, getToken });
    refused.add(first);
    await rekey.client.listPayments(first);
    await rekey.client.listPayments(first);
    expect(getToken).toHaveBeenCalledTimes(1);
  });

  it('gives up after one retry', async () => {
    const first = jwt('first');
    const second = jwt('second', 3600);
    const getToken = vi.fn(async () => second);
    await mount({ accessToken: first, getToken });
    refused.add(first).add(second);
    sentTokens.length = 0;

    await expect(rekey.client.listPayments(first)).rejects.toMatchObject({ code: 'USER_TOKEN_INVALID' });
    expect(sentTokens).toEqual([first, second]);
    expect(getToken).toHaveBeenCalledTimes(1);
  });

  it('never repeats a call refused for another reason, such as a wrong password', async () => {
    const getToken = vi.fn();
    const token = jwt('first');
    await mount({ accessToken: token, getToken });
    api.mockClear();
    api.mockResolvedValueOnce(
      json(401, { success: false, error: { code: 'INVALID_CREDENTIALS', message: 'wrong password' } }),
    );
    await expect(
      rekey.client.changePassword(token, { currentPassword: 'a', newPassword: 'b' }),
    ).rejects.toMatchObject({ code: 'INVALID_CREDENTIALS' });
    expect(api).toHaveBeenCalledTimes(1);
    expect(getToken).not.toHaveBeenCalled();
  });

  it("never retries one user's call with another user's token", async () => {
    const getToken = vi.fn();
    await mount({ accessToken: jwt('first'), getToken });
    const someoneElse = jwt('other', FIFTEEN_MINUTES, 'eu_other');
    refused.add(someoneElse);
    sentTokens.length = 0;
    await expect(rekey.client.listPayments(someoneElse)).rejects.toMatchObject({ code: 'USER_TOKEN_INVALID' });
    expect(sentTokens).toEqual([someoneElse]);
    expect(getToken).not.toHaveBeenCalled();
  });

  it('reports a refresh that could not be made without signing the user out', async () => {
    const first = jwt('first');
    await mount({ accessToken: first, getToken: () => Promise.reject(new Error('offline')) });
    refused.add(first);
    await act(() =>
      expect(rekey.client.listPayments(first)).rejects.toMatchObject({ code: 'SESSION_REFRESH_FAILED' }),
    );
    expect(state()).toBe('signed in');
  });
});

describe('a session that is over', () => {
  it.each([
    ['getToken resolves null', () => Promise.resolve(null)],
    [
      'getToken rejects with a refresh verdict',
      () => Promise.reject(new RekeyError({ code: 'REFRESH_TOKEN_REVOKED', message: 'ended', statusCode: 401 })),
    ],
  ])('signs the user out and tells the app once when %s', async (_when, getToken) => {
    const first = jwt('first');
    const onSignedOut = vi.fn();
    await mount({ accessToken: first, initialUser: fakeUser, getToken, onSignedOut });
    expect(state()).toBe('signed in');
    refused.add(first);

    await act(async () => {
      await Promise.allSettled([rekey.client.listPayments(first), rekey.client.listPayments(first)]);
    });

    expect(state()).toBe('signed out');
    expect(onSignedOut).toHaveBeenCalledTimes(1);
    await expect(rekey.getAccessToken()).resolves.toBeNull();
  });

  it('does not sign out for a refresh another tab won', async () => {
    const first = jwt('first');
    const raced = new RekeyError({ code: 'REFRESH_TOKEN_RACED', message: 'raced', statusCode: 401 });
    await mount({ accessToken: first, getToken: () => Promise.reject(raced) });
    await elapse(FIFTEEN_MINUTES - 60);
    expect(state()).toBe('signed in');
  });

  it('signs in again through refresh() once the server has a new session', async () => {
    const getToken = vi.fn().mockResolvedValueOnce(null).mockResolvedValue(jwt('next'));
    await mount({ getToken });
    expect(state()).toBe('signed out');
    await act(() => rekey.refresh());
    expect(state()).toBe('signed in');
  });
});

describe('the first token', () => {
  it('is asked for once, under StrictMode too, when no accessToken prop is given', async () => {
    const getToken = vi.fn(async () => jwt('first'));
    render(<StrictMode>{provider({ getToken })}</StrictMode>);
    expect(state()).toBe('loading');
    await elapse(0);
    expect(state()).toBe('signed in');
    expect(getToken).toHaveBeenCalledTimes(1);
  });

  it('is not asked for when the server rendered the visitor as signed out', async () => {
    const getToken = vi.fn();
    const onSignedOut = vi.fn();
    await mount({ accessToken: null, getToken, onSignedOut });
    expect(state()).toBe('signed out');
    expect(getToken).not.toHaveBeenCalled();
    expect(onSignedOut).not.toHaveBeenCalled();
  });

  it('is not reported as a sign-out when a visitor has no session', async () => {
    const onSignedOut = vi.fn();
    await mount({ getToken: async () => null, onSignedOut });
    expect(state()).toBe('signed out');
    expect(onSignedOut).not.toHaveBeenCalled();
  });
});

describe('refreshUrl', () => {
  function endpointAnswers(answer: () => Response): void {
    vi.stubGlobal('fetch', (url: string, init?: RequestInit) =>
      url === '/api/auth/token' ? endpoint(url, init, answer) : api(url, init),
    );
  }
  const endpoint = vi.fn(async (_url: string, _init: RequestInit | undefined, answer: () => Response) => answer());
  beforeEach(() => {
    endpoint.mockClear();
  });

  it('POSTs with cookies and takes the accessToken from the answer', async () => {
    const second = jwt('second', 3600);
    endpointAnswers(() => json(200, { accessToken: second }));
    await mount({ accessToken: jwt('first'), refreshUrl: '/api/auth/token' });
    await elapse(FIFTEEN_MINUTES - 60);
    expect(endpoint.mock.calls[0]![1]).toMatchObject({ method: 'POST', credentials: 'include' });
    await expect(rekey.getAccessToken()).resolves.toBe(second);
  });

  it.each([
    ['401', () => json(401, {}), 'signed out'],
    ['a null token', () => json(200, { accessToken: null }), 'signed out'],
    ['500', () => json(500, {}), 'signed in'],
    ['an HTML page', () => new Response('<html>', { status: 200 }), 'signed in'],
  ])('leaves the right state after %s', async (_answer, answer, expected) => {
    endpointAnswers(answer);
    await mount({ accessToken: jwt('first'), refreshUrl: '/api/auth/token' });
    await elapse(FIFTEEN_MINUTES - 60);
    expect(state()).toBe(expected);
  });
});

describe('without getToken or refreshUrl', () => {
  it('sends the accessToken prop as it is, never retries and sets no timer', async () => {
    const first = jwt('first');
    await mount({ accessToken: first });
    expect(vi.getTimerCount()).toBe(0);
    await expect(rekey.getAccessToken()).resolves.toBe(first);

    refused.add(first);
    sentTokens.length = 0;
    await expect(rekey.client.listPayments(first)).rejects.toMatchObject({ code: 'USER_TOKEN_INVALID' });
    expect(sentTokens).toEqual([first]);
    expect(state()).toBe('signed in');
  });
});
