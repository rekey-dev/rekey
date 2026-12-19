import { createHash } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import {
  handoffBinding,
  handoffCookieName,
  handoffCookieOptions,
  handoffCookieValue,
  isHandoffCode,
  newHandoffState,
  readHandoffCookie,
  spendHandoff,
} from '@/lib/handoff';

describe('the state a panel sign-in keeps in this browser', () => {
  it('sends the panel only the hash the API checks the state against', () => {
    const state = newHandoffState();
    expect(state).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(newHandoffState()).not.toBe(state);
    const binding = handoffBinding(state);
    expect(binding).toBe(createHash('sha256').update(state).digest('base64url'));
    expect(binding).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(binding).not.toBe(state);
  });

  it('reads back the portal, the state and where to go, and nothing it did not write', () => {
    const state = newHandoffState();
    expect(readHandoffCookie(handoffCookieValue('acme', state, '/acme/customers/eu_1?x=a.b;c'))).toEqual({
      slug: 'acme',
      state,
      next: '/acme/customers/eu_1?x=a.b;c',
    });
    expect(readHandoffCookie(handoffCookieValue('acme', state, null))).toEqual({ slug: 'acme', state, next: null });
    expect(readHandoffCookie(undefined)).toBeNull();
    // The shape it had before the slug was part of it.
    expect(readHandoffCookie(state)).toBeNull();
    expect(readHandoffCookie(`acme.short`)).toBeNull();
    expect(readHandoffCookie(`Not A Slug.${state}`)).toBeNull();
    expect(readHandoffCookie(`acme.${state}.x.y`)).toBeNull();
  });

  it('is a __Host- cookie that crosses sites over HTTPS, and a same-site one on plain-HTTP development', () => {
    expect(handoffCookieName(true)).toBe('__Host-rk_support_handoff');
    // What the browser requires of a __Host- cookie: Secure, Path=/, no Domain.
    expect(handoffCookieOptions(true)).toEqual({ httpOnly: true, secure: true, sameSite: 'none', path: '/', maxAge: 600 });
    expect(handoffCookieName(false)).toBe('rk_support_handoff');
    expect(handoffCookieOptions(false)).toEqual({ httpOnly: true, secure: false, sameSite: 'lax', path: '/', maxAge: 600 });
    // Cleared with the same attributes, or a browser ignores the deletion.
    expect(handoffCookieOptions(true, 0)).toMatchObject({ secure: true, path: '/', maxAge: 0 });
  });

  it('sends the API only a code shaped as it mints them', () => {
    expect(isHandoffCode(newHandoffState())).toBe(true);
    expect(isHandoffCode('abc')).toBe(false);
    expect(isHandoffCode(`${newHandoffState()}&x=1`)).toBe(false);
    expect(isHandoffCode(null)).toBe(false);
  });
});

describe('spending a code the panel posted', () => {
  const code = newHandoffState();
  const state = newHandoffState();

  it('spends it with this browser’s state when the cookie is for this portal', async () => {
    const spend = vi.fn(async () => 'session');
    const spent = await spendHandoff({ slug: 'acme', code, cookie: readHandoffCookie(handoffCookieValue('acme', state, '/acme/x')), spend });
    expect(spend).toHaveBeenCalledWith({ code, slug: 'acme', state });
    expect(spent).toEqual({ kind: 'session', session: 'session', next: '/acme/x' });
  });

  it('still spends it, with a state that cannot match, when this browser holds none for this portal', async () => {
    for (const cookie of [null, readHandoffCookie('garbage'), readHandoffCookie(handoffCookieValue('other', state, null))]) {
      const refusal = new Error('SUPPORT_HANDOFF_INVALID');
      const spend = vi.fn(async () => {
        throw refusal;
      });
      const spent = await spendHandoff({ slug: 'acme', code, cookie, spend });
      expect(spend).toHaveBeenCalledTimes(1);
      const sent = (spend.mock.calls[0] as unknown as [{ code: string; slug: string; state: string }])[0];
      expect(sent.code).toBe(code);
      expect(sent.slug).toBe('acme');
      expect(sent.state).toMatch(/^[A-Za-z0-9_-]{43}$/);
      expect(sent.state).not.toBe(state);
      expect(spent).toEqual({ kind: 'no-state', error: refusal });
    }
  });

  it('refuses even if the API were to accept an unmatched state', async () => {
    const spent = await spendHandoff({ slug: 'acme', code, cookie: null, spend: async () => 'session' });
    expect(spent.kind).toBe('no-state');
  });

  it('sends nothing for something that is not a code', async () => {
    const spend = vi.fn(async () => 'session');
    expect(await spendHandoff({ slug: 'acme', code: 'abc', cookie: null, spend })).toEqual({ kind: 'no-code' });
    expect(await spendHandoff({ slug: 'acme', code: null, cookie: null, spend })).toEqual({ kind: 'no-code' });
    expect(spend).not.toHaveBeenCalled();
  });
});
