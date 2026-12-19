import { describe, expect, it } from 'vitest';
import { isSlug, loginPathFor, nextWithin, slugOfPath, staleSessionRedirect } from '@/lib/session-refresh';

describe('which Application a portal path belongs to', () => {
  it("reads the slug from the first segment, and never takes one of this app's own routes for one", () => {
    expect(slugOfPath('/acme-prod/customers/eu_1?x=1')).toBe('acme-prod');
    expect(slugOfPath('/sign-out')).toBeNull();
    expect(slugOfPath('/session/refresh')).toBeNull();
    expect(slugOfPath('/')).toBeNull();
    expect(isSlug('Acme')).toBe(false);
    expect(isSlug('a/b')).toBe(false);
    expect(isSlug('..')).toBe(false);
  });

  it('sends a dead session to the sign-in page of the portal it was in', () => {
    expect(loginPathFor('/acme-prod/customers/eu_1')).toBe('/acme-prod/login');
    expect(loginPathFor('/session/refresh')).toBe('/');
  });
});

describe('where sign-in may send the browser afterwards', () => {
  it('keeps a destination inside the same portal', () => {
    expect(nextWithin('acme-prod', '/acme-prod/customers/eu_1')).toBe('/acme-prod/customers/eu_1');
  });

  it("drops another portal, another site and the portal's own signed-out pages", () => {
    expect(nextWithin('acme-prod', '/other-app/customers/eu_1')).toBeNull();
    expect(nextWithin('acme-prod', 'https://evil.example/acme-prod')).toBeNull();
    expect(nextWithin('acme-prod', '//evil.example/acme-prod')).toBeNull();
    expect(nextWithin('acme-prod', '/acme-prod/login')).toBeNull();
    expect(nextWithin('acme-prod', '/acme-prod/mfa?next=x')).toBeNull();
    expect(nextWithin('acme-prod', '/acme-prod/session/handoff?code=x')).toBeNull();
    expect(nextWithin('acme-prod', '/acme-prod/workspace')).toBeNull();
    expect(nextWithin('acme-prod', undefined)).toBeNull();
  });
});

describe('a page request with a refresh cookie and no access cookie', () => {
  const stale = { method: 'GET', hasAccess: false, hasRefresh: true };

  it('is sent through the refresh route and back to the page it asked for', () => {
    const to = staleSessionRedirect({ ...stale, url: new URL('https://support.example.com/acme-prod/customers/eu_1') });
    expect(to).toBe('/session/refresh?next=%2Facme-prod%2Fcustomers%2Feu_1');
  });

  it('is left alone on the signed-out pages, where there is nothing to refresh for', () => {
    expect(staleSessionRedirect({ ...stale, url: new URL('https://support.example.com/acme-prod/login') })).toBeNull();
    expect(staleSessionRedirect({ ...stale, url: new URL('https://support.example.com/acme-prod/mfa') })).toBeNull();
    // A sign-in handoff brings a new session of its own; renewing the old one first is wasted.
    expect(staleSessionRedirect({ ...stale, url: new URL('https://support.example.com/acme-prod/session/handoff?code=x') })).toBeNull();
    expect(staleSessionRedirect({ ...stale, url: new URL('https://support.example.com/healthz') })).toBeNull();
  });
});
